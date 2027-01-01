// Discord Webhook Integration for Game Server Notifications

import { classifyDiscordFailure } from "@/lib/discord-errors";

export type ServerStatus = "online" | "offline";

export type WebhookEvent = 
  | "server_created"
  | "server_started"
  | "server_stopped"
  | "server_restarted"
  | "server_crashed"
  | "server_deleted"
  | "server_updated"
  | "server_installed"
  | "server_backup"
  | "server_cloned"
  | "user_login"
  | "user_registered"
  | "player_joined"
  | "player_left"
  | "scheduled_task"
  | "resource_limit"
  | "threshold_alert";

interface WebhookPayload {
  serverName: string;
  gameName: string;
  gameIcon?: string;
  ipv4?: string | null;
  ipv6?: string | null;
  port: number;
  event: WebhookEvent;
  message?: string;
  playerCount?: number;
  maxPlayers?: number;
  /** Explicit up/down state; when omitted server lifecycle events derive it. */
  serverStatus?: ServerStatus;
  extra?: Record<string, string | number>;
}

const EVENT_COLORS: Record<WebhookEvent, number> = {
  server_created: 0x22c55e,   // Green
  server_started: 0x3b82f6,   // Blue
  server_stopped: 0xf59e0b,   // Amber
  server_restarted: 0xa855f7, // Purple
  server_crashed: 0xef4444,   // Red
  server_deleted: 0x64748b,   // Gray
  server_updated: 0x06b6d4,   // Cyan
  server_installed: 0x06b6d4, // Cyan
  server_backup: 0x8b5cf6,   // Violet
  server_cloned: 0x14b8a6,   // Teal
  user_login: 0x6366f1,      // Indigo
  user_registered: 0x22d3ee, // Sky
  player_joined: 0x10b981,    // Emerald
  player_left: 0xf97316,      // Orange
  scheduled_task: 0x0ea5e9,   // Sky-500 — automation, not a human action
  resource_limit: 0xef4444,   // Red — the watchdog stopping a server
  threshold_alert: 0xf59e0b,  // Amber — host trending toward trouble
};

const EVENT_TITLES: Record<WebhookEvent, string> = {
  server_created: "🆕 Server Created",
  server_started: "▶️ Server Started",
  server_stopped: "⏹️ Server Stopped",
  server_restarted: "🔄 Server Restarted",
  server_crashed: "💥 Server Crashed",
  server_deleted: "🗑️ Server Deleted",
  server_updated: "📝 Server Updated",
  server_installed: "📥 Files Installed",
  server_backup: "💾 Backup Created",
  server_cloned: "📑 Server Cloned",
  user_login: "🔑 User Login",
  user_registered: "📝 User Registered",
  player_joined: "👋 Player Joined",
  player_left: "👋 Player Left",
  scheduled_task: "⏰ Scheduled Task",
  resource_limit: "⛔ Resource Limit",
  threshold_alert: "⚠️ Threshold Alert",
};

/**
 * Every embed carries a status dot: an explicit serverStatus wins, server
 * lifecycle events derive one (a started server is up, a stopped one is not),
 * and account events are not about a server at all, so they get no dot.
 */
const SERVER_LIFECYCLE_EVENTS: ReadonlySet<WebhookEvent> = new Set([
  "server_created",
  "server_started",
  "server_stopped",
  "server_restarted",
  "server_crashed",
  "server_deleted",
  "server_updated",
  "server_installed",
  "server_backup",
  "server_cloned",
]);

function statusFor(payload: WebhookPayload): ServerStatus | null {
  if (payload.serverStatus === "online" || payload.serverStatus === "offline") {
    return payload.serverStatus;
  }
  if (!SERVER_LIFECYCLE_EVENTS.has(payload.event)) return null;
  return payload.event === "server_started" || payload.event === "server_restarted"
    ? "online"
    : "offline";
}

/** Optional detail the notify* helpers accept so callers stay terse. */
export interface NotificationExtras {
  serverStatus?: ServerStatus;
  playerCount?: number;
  maxPlayers?: number;
}

/**
 * Discord accepts webhooks on two hostnames, and both are handed out by the
 * client depending on age and platform. Rejecting the legacy one silently
 * breaks perfectly valid webhooks.
 */
const WEBHOOK_URL_RE =
  /^https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;

/** True when the string is a usable Discord webhook endpoint. */
export function isValidWebhookUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && WEBHOOK_URL_RE.test(url.trim());
}

/**
 * Pick the webhook to use for a server.
 *
 * A per-server webhook wins; otherwise fall back to DISCORD_WEBHOOK_URL, which
 * .env.example and the README have always documented as the panel-wide default
 * but which nothing actually read.
 */
export function resolveWebhookUrl(serverWebhook?: string | null): string | null {
  const perServer = serverWebhook?.trim() || "";
  if (isValidWebhookUrl(perServer)) return perServer;

  // A malformed per-server value should not silence notifications entirely -
  // fall through to the panel-wide webhook rather than returning nothing.
  const global = process.env.DISCORD_WEBHOOK_URL?.trim() || "";
  return isValidWebhookUrl(global) ? global : null;
}

export async function sendDiscordWebhook(
  webhookUrl: string,
  payload: WebhookPayload
): Promise<{ success: boolean; error?: string; gone?: boolean; code?: number }> {
  if (!isValidWebhookUrl(webhookUrl)) {
    return { success: false, error: "Invalid Discord webhook URL" };
  }

  const connectionString = payload.ipv4 
    ? `\`${payload.ipv4}:${payload.port}\``
    : payload.ipv6 
      ? `\`[${payload.ipv6}]:${payload.port}\``
      : `Port \`${payload.port}\``;

  const fields = [];

  // Status dot first: the single at-a-glance answer to "is the server up?".
  const status = statusFor(payload);
  if (status) {
    fields.push({
      name: "Status",
      value: status === "online" ? "🟢 Online" : "🔴 Offline",
      inline: false,
    });
  }

  fields.push(
    { name: "🎮 Game", value: payload.gameName, inline: true },
    { name: "🌐 Connection", value: connectionString, inline: true },
  );

  // Players is always present so the count is never silently absent — an
  // unknown count renders as an em dash rather than a missing row.
  const playersValue = payload.playerCount !== undefined
    ? `${payload.playerCount}${payload.maxPlayers ? `/${payload.maxPlayers}` : ""}`
    : payload.maxPlayers
      ? `—/${payload.maxPlayers}`
      : "—";
  fields.push({ name: "👥 Players", value: playersValue, inline: true });

  if (payload.extra) {
    for (const [key, value] of Object.entries(payload.extra)) {
      fields.push({ name: key, value: String(value), inline: true });
    }
  }

  const embed = {
    title: EVENT_TITLES[payload.event],
    description: payload.message || `**${payload.serverName}**`,
    color: EVENT_COLORS[payload.event],
    fields,
    thumbnail: {
      url: getGameThumbnail(payload.gameName),
    },
    footer: {
      text: "GameServer Manager",
    },
    timestamp: new Date().toISOString(),
  };

  const discordPayload = {
    username: "GameServer Manager",
    embeds: [embed],
  };

  try {
    // Discord occasionally stalls; without a deadline this keeps a panel
    // request open for the platform's default socket timeout.
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(discordPayload),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // Discord answers failures with `{"message": "...", "code": 10015}`. The
      // raw string ("Discord API error: 404 - {...") tells an operator nothing
      // about the fix, and a deleted webhook (`10015 Unknown Webhook`) is
      // permanent: every later notification 404s the same way. Classifying it
      // here means the panel can say what happened and repair it.
      const failure = classifyDiscordFailure(res.status, text, res.headers.get("retry-after"));
      console.error(
        `[discord] ${payload.event} for "${payload.serverName}": ${failure.error}`,
        failure.code !== undefined ? { code: failure.code } : undefined
      );
      return { success: false, error: failure.error, gone: failure.gone, code: failure.code };
    }

    return { success: true };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error(`[discord] ${payload.event} for "${payload.serverName}" failed: ${msg}`);
    return { success: false, error: msg };
  }
}

function getGameThumbnail(gameName: string): string {
  // Return game-specific thumbnails or a default
  const thumbnails: Record<string, string> = {
    "Minecraft": "https://i.imgur.com/QlZLJ0j.png",
    "Counter-Strike 2": "https://i.imgur.com/c7RCqBM.png",
    "Rust": "https://i.imgur.com/1SYuXGd.png",
    "ARK: Survival Evolved": "https://i.imgur.com/VuOH9Xz.png",
    "Valheim": "https://i.imgur.com/FEEbvXj.png",
    "7 Days to Die": "https://i.imgur.com/B8b8Y5K.png",
    "Garry's Mod": "https://i.imgur.com/qM4E8Yp.png",
    "Team Fortress 2": "https://i.imgur.com/QY4O9Rw.png",
  };
  return thumbnails[gameName] || "https://i.imgur.com/AfFp7pu.png";
}

// Queue for rate limiting Discord webhooks
const webhookQueue: Array<{ url: string; payload: WebhookPayload }> = [];
let isProcessingQueue = false;

export function queueDiscordWebhook(webhookUrl: string, payload: WebhookPayload) {
  webhookQueue.push({ url: webhookUrl, payload });
  processQueue();
}

async function processQueue() {
  if (isProcessingQueue || webhookQueue.length === 0) return;
  
  isProcessingQueue = true;
  
  while (webhookQueue.length > 0) {
    const item = webhookQueue.shift();
    if (item) {
      await sendDiscordWebhook(item.url, item.payload);
      // Discord rate limit: ~30 requests per minute per webhook
      await new Promise((resolve) => setTimeout(resolve, 2100));
    }
  }
  
  isProcessingQueue = false;
}

// Helper to send common notifications
export async function notifyServerCreated(
  webhookUrl: string,
  serverName: string,
  gameName: string,
  gameIcon: string,
  ipv4: string | null,
  ipv6: string | null,
  port: number,
  extras?: NotificationExtras
) {
  return sendDiscordWebhook(webhookUrl, {
    serverName,
    gameName,
    gameIcon,
    ipv4,
    ipv6,
    port,
    event: "server_created",
    message: `**${serverName}** has been created and is ready to install!`,
    ...extras,
  });
}

export async function notifyServerStarted(
  webhookUrl: string,
  serverName: string,
  gameName: string,
  ipv4: string | null,
  ipv6: string | null,
  port: number,
  extras?: NotificationExtras
) {
  return sendDiscordWebhook(webhookUrl, {
    serverName,
    gameName,
    ipv4,
    ipv6,
    port,
    event: "server_started",
    message: `**${serverName}** is now online and accepting connections!`,
    ...extras,
  });
}

export async function notifyServerStopped(
  webhookUrl: string,
  serverName: string,
  gameName: string,
  port: number,
  extras?: NotificationExtras
) {
  return sendDiscordWebhook(webhookUrl, {
    serverName,
    gameName,
    port,
    event: "server_stopped",
    message: `**${serverName}** has been stopped.`,
    ...extras,
  });
}

export async function notifyServerCrashed(
  webhookUrl: string,
  serverName: string,
  gameName: string,
  port: number,
  exitCode?: number,
  extras?: NotificationExtras
) {
  return sendDiscordWebhook(webhookUrl, {
    serverName,
    gameName,
    port,
    event: "server_crashed",
    message: `⚠️ **${serverName}** has crashed unexpectedly!`,
    extra: exitCode !== undefined ? { "Exit Code": exitCode } : undefined,
    ...extras,
  });
}

/**
 * Human-readable one-liner for a scheduled-task result. Pure so the wording
 * (which travels straight into a public Discord channel) is unit-tested.
 */
export function buildScheduledTaskMessage(
  taskType: string,
  serverName: string,
  ok: boolean,
  detail?: string
): string {
  const what = `Scheduled **${taskType}** of **${serverName}**`;
  if (!ok) {
    return `⚠️ ${what} failed${detail ? `: ${detail}` : ""}`;
  }
  return `⏰ ${what} completed${detail ? ` — ${detail}` : ""}`;
}

/**
 * Notify Discord that a scheduled task (restart/backup/update/command) ran.
 * Routed through the rate-limiting queue: several tasks can fall due in the
 * same tick, and Discord allows ~30 posts/minute per webhook.
 */
export function notifyScheduledTask(
  webhookUrl: string,
  opts: {
    serverName: string;
    gameName: string;
    port: number;
    taskType: string;
    ok: boolean;
    detail?: string;
    serverStatus?: ServerStatus;
    nextRun?: Date | null;
  }
): void {
  queueDiscordWebhook(webhookUrl, {
    serverName: opts.serverName,
    gameName: opts.gameName,
    port: opts.port,
    event: "scheduled_task",
    serverStatus: opts.serverStatus,
    message: buildScheduledTaskMessage(opts.taskType, opts.serverName, opts.ok, opts.detail),
    extra: opts.nextRun
      ? { "Next Run": opts.nextRun.toISOString().replace("T", " ").slice(0, 16) + " UTC" }
      : undefined,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Bot API — channel provisioning
//
//  A webhook URL can only POST messages into one already-existing channel. It
//  cannot create channels: that is POST /guilds/{id}/channels, which requires a
//  Bot token with MANAGE_CHANNELS. So "a channel per server" needs a bot
//  configured in addition to (or instead of) a plain webhook.
//
//  The flow per server is therefore:
//    1. create the channel in the configured category
//    2. create a webhook inside that channel
//    3. store that webhook on the server row, so every later notification uses
//       the ordinary webhook path and costs no bot calls
// ─────────────────────────────────────────────────────────────────────────────

const DISCORD_API = "https://discord.com/api/v10";

export interface BotConfig {
  token: string;
  guildId: string;
  /** Optional category (channel type 4) to nest new channels under. */
  categoryId?: string | null;
}

/** True when a bot token and guild id are both configured. */
export function isBotConfigured(cfg: Partial<BotConfig> | null | undefined): cfg is BotConfig {
  return Boolean(cfg?.token?.trim() && cfg?.guildId?.trim());
}

/**
 * Discord channel names are lowercased and stripped of most punctuation by the
 * API anyway; normalising up front means the stored name matches what people
 * actually see, and avoids a confusing rename on Discord's side.
 */
export function toChannelName(serverName: string, prefix = ""): string {
  const base = `${prefix}${serverName}`
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  // Discord allows 1-100 characters; fall back rather than send an empty name.
  return (base || "game-server").slice(0, 100);
}

/**
 * How long Discord asked us to wait, in milliseconds.
 *
 * A 429 body carries `retry_after` in (fractional) seconds; the header is the
 * fallback and older gateway versions only send that. Without this the caller
 * can only log "rate limited" and try again on its next tick, which is how a
 * rate-limited channel rename turns into a channel name that never updates.
 */
function retryAfterMs(res: Response, body: string): number | undefined {
  let seconds: number | undefined;
  try {
    const parsed = JSON.parse(body) as { retry_after?: unknown };
    if (typeof parsed.retry_after === "number" && Number.isFinite(parsed.retry_after)) {
      seconds = parsed.retry_after;
    }
  } catch {
    // Not JSON (or empty) — the header is authoritative then.
  }
  if (seconds === undefined) {
    const header = Number(res.headers.get("retry-after"));
    if (Number.isFinite(header)) seconds = header;
  }
  if (seconds === undefined || seconds < 0) return undefined;
  // A tiny pad so a retry after "0.5s" is not rejected for being 3ms early.
  return Math.ceil(seconds * 1000) + 250;
}

async function discordApi(
  cfg: BotConfig,
  path: string,
  init: RequestInit = {}
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; retryAfterMs?: number; gone?: boolean; code?: number }
> {
  try {
    const res = await fetch(`${DISCORD_API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bot ${cfg.token}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
      signal: AbortSignal.timeout(10_000),
    });

    const text = await res.text().catch(() => "");
    if (!res.ok) {
      // A 429 is the one failure with a deadline attached, and the body — not
      // the header — is where Discord puts it for most routes.
      const waitMs = res.status === 429 ? retryAfterMs(res, text) : undefined;
      const failure = classifyDiscordFailure(res.status, text, res.headers.get("retry-after"));
      // Map the failures an operator will actually hit onto actionable text,
      // rather than surfacing a bare numeric code.
      let error: string;
      switch (res.status) {
        case 401: error = "Invalid bot token"; break;
        case 403: error = "Bot lacks permission — it needs Manage Channels and Manage Webhooks in that server"; break;
        // A 404 is not always the guild: on /channels/... it is a deleted
        // channel, and on a webhook route it is a deleted webhook (10015). The
        // classified text says which, so keep it instead of blaming the guild.
        case 404: error = failure.gone && failure.code === 10015
          ? failure.error
          : "Guild or category not found — check the server (guild) ID and that the bot has been invited"; break;
        case 429: error = `Rate limited by Discord (retry-after: ${waitMs !== undefined ? Math.round(waitMs / 1000) : "?"}s)`; break;
        default:  error = `Discord API ${res.status}: ${text.slice(0, 200)}${failure.code !== undefined ? ` (code ${failure.code})` : ""}`;
      }
      console.error(`[discord] ${init.method || "GET"} ${path} failed: ${error}`);
      return { ok: false, error, retryAfterMs: waitMs, gone: failure.gone, code: failure.code };
    }

    return { ok: true, data: text ? JSON.parse(text) : {} };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error(`[discord] ${init.method || "GET"} ${path} threw: ${msg}`);
    return { ok: false, error: msg };
  }
}

/** Verify the bot token and guild, returning the guild name on success. */
export async function verifyBot(cfg: BotConfig): Promise<{ ok: boolean; guildName?: string; error?: string }> {
  const res = await discordApi(cfg, `/guilds/${encodeURIComponent(cfg.guildId)}`);
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, guildName: String(res.data.name ?? "") };
}

export interface ProvisionResult {
  ok: boolean;
  channelId?: string;
  channelName?: string;
  webhookUrl?: string;
  /** True when there was nothing to provision (e.g. no public IP address). */
  skipped?: boolean;
  error?: string;
}

/**
 * Create a text channel for a server and a webhook inside it.
 *
 * Returns the webhook URL so the caller can store it on the server row; all
 * later notifications then go through the normal webhook path.
 */
export async function provisionServerChannel(
  cfg: BotConfig,
  serverName: string,
  opts: { prefix?: string; topic?: string } = {}
): Promise<ProvisionResult> {
  const name = toChannelName(serverName, opts.prefix ?? "");

  const channel = await discordApi(cfg, `/guilds/${encodeURIComponent(cfg.guildId)}/channels`, {
    method: "POST",
    body: JSON.stringify({
      name,
      type: 0, // GUILD_TEXT
      topic: opts.topic ?? `Status notifications for ${serverName} — GameServer Manager`,
      ...(cfg.categoryId ? { parent_id: cfg.categoryId } : {}),
    }),
  });
  if (!channel.ok) return { ok: false, error: channel.error };

  const channelId = String(channel.data.id ?? "");
  if (!channelId) return { ok: false, error: "Discord did not return a channel id" };

  const webhook = await discordApi(cfg, `/channels/${channelId}/webhooks`, {
    method: "POST",
    body: JSON.stringify({ name: "GameServer Manager" }),
  });
  if (!webhook.ok) {
    // The channel exists but is unusable without a webhook. Say so precisely
    // rather than reporting a generic failure.
    return {
      ok: false,
      channelId,
      channelName: name,
      error: `Channel #${name} was created but the webhook could not be: ${webhook.error}`,
    };
  }

  const token = String(webhook.data.token ?? "");
  const id = String(webhook.data.id ?? "");
  if (!id || !token) return { ok: false, error: "Discord did not return webhook credentials" };

  return {
    ok: true,
    channelId,
    channelName: name,
    webhookUrl: `https://discord.com/api/webhooks/${id}/${token}`,
  };
}

/**
 * Create a fresh webhook inside a channel that already exists.
 *
 * This is the repair for `10015 Unknown Webhook`: the channel is fine, but the
 * webhook the panel stored in it was deleted (or replaced) in Discord, so every
 * notification to the old URL 404s. Re-creating the webhook keeps the operator's
 * channel — and its history, pins and permissions — while restoring delivery.
 */
export async function provisionWebhookInChannel(
  cfg: BotConfig,
  channelId: string,
  name = "GameServer Manager"
): Promise<{ ok: true; webhookUrl: string; id: string } | { ok: false; error: string }> {
  if (!/^\d{5,25}$/.test(channelId)) return { ok: false, error: "Invalid channel id" };
  const webhook = await discordApi(cfg, `/channels/${encodeURIComponent(channelId)}/webhooks`, {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  if (!webhook.ok) return { ok: false, error: webhook.error };
  const token = String(webhook.data.token ?? "");
  const id = String(webhook.data.id ?? "");
  if (!id || !token) return { ok: false, error: "Discord did not return webhook credentials" };
  return { ok: true, webhookUrl: `https://discord.com/api/webhooks/${id}/${token}`, id };
}

/**
 * Whether a webhook URL still exists.
 *
 * Discord answers a deleted webhook with `404 {"message":"Unknown Webhook",
 * "code":10015}` on every route — including the plain GET — so this is the
 * cheap way to find servers whose notifications have silently stopped. The
 * webhook token authenticates the read; no bot token is needed.
 *
 * A 404 (or 10015) is a definite "gone". Anything else — a proxy, a network
 * blip, a 429 — is reported as `unknown` so the caller never replaces a webhook
 * that is probably fine.
 */
export async function webhookExists(
  webhookUrl: string
): Promise<{ exists: boolean; unknown?: boolean; error?: string }> {
  if (!isValidWebhookUrl(webhookUrl)) {
    return { exists: false, unknown: true, error: "Not a Discord webhook URL" };
  }
  try {
    const res = await fetch(webhookUrl.trim(), {
      method: "GET",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { exists: true };
    const text = await res.text().catch(() => "");
    const failure = classifyDiscordFailure(res.status, text, res.headers.get("retry-after"));
    if (failure.gone) return { exists: false };
    return { exists: false, unknown: true, error: failure.error };
  } catch (e: unknown) {
    return { exists: false, unknown: true, error: e instanceof Error ? e.message : "Network error" };
  }
}

/** Delete a channel the panel created, used when its server is deleted. */
export async function deleteChannel(cfg: BotConfig, channelId: string): Promise<{ ok: boolean; error?: string }> {
  const res = await discordApi(cfg, `/channels/${encodeURIComponent(channelId)}`, { method: "DELETE" });
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

/**
 * Rename a channel — the WolfET-style "status in the channel name" update.
 *
 * The heading is what the operator sees first in Discord, so the background
 * loop calls this whenever a server's up/down state changes (and, less often,
 * when the player count or map does). Discord lowercases channel names and
 * caps them at 100 characters; both are handled here.
 *
 * `retryAfterMs` is passed through from Discord's 429 so the caller can back
 * off instead of spending its next attempt on a doomed request.
 */
export async function renameChannel(
  cfg: BotConfig,
  channelId: string,
  name: string
): Promise<{ ok: true; name: string } | { ok: false; error?: string; retryAfterMs?: number }> {
  const safe = truncateChannelName(name);
  if (!safe || !/^\d{5,25}$/.test(channelId)) return { ok: false, error: "Invalid channel name or id" };
  const res = await discordApi(cfg, `/channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name: safe }),
  });
  return res.ok ? { ok: true, name: safe } : { ok: false, error: res.error, retryAfterMs: res.retryAfterMs };
}

/**
 * Normalise a channel name the way Discord will store it.
 *
 * Lowercased, whitespace collapsed, capped at 100 characters — and capped by
 * *code points*, not UTF-16 units, so a name ending in an emoji (two units)
 * is never cut in half and rejected as invalid.
 */
export function truncateChannelName(name: string): string {
  const safe = name.toLowerCase().replace(/\s+/g, " ").trim();
  const points = [...safe];
  return points.length > 100 ? points.slice(0, 100).join("") : safe;
}

/** Discord's hard limit on a channel name, in code points. */
export const MAX_CHANNEL_NAME_LENGTH = 100;

/**
 * Strip characters that cannot appear in a channel name, or that are a
 * hazard in one.
 *
 * Control characters (newlines, tabs, zero-width separators) can break the
 * Discord API's validation or smuggle a second line into the channel list,
 * and `@` is stripped so a server named after a mention cannot produce a
 * channel that looks like one. Whitespace collapses to single spaces — Discord
 * displays spaces in channel names as dashes anyway.
 */
export function sanitizeChannelName(value: string | null | undefined): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g, " ")
    .replace(/@/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Take the first `max` code points of a string (never splitting an emoji). */
function clampCodePoints(value: string, max: number): string {
  if (max <= 0) return "";
  const points = [...value];
  return points.length > max ? points.slice(0, max).join("") : value;
}

/** Cap a channel heading at Discord's limit without lowercasing it. */
function fitChannelName(name: string): string {
  return clampCodePoints(name, MAX_CHANNEL_NAME_LENGTH);
}

/** Discord refuses an empty channel name; this is the fallback. */
export const DEFAULT_CHANNEL_LABEL = "server";

/**
 * The short label a channel heading uses for a game: "ET", "counter",
 * "minecraft".
 *
 * The WolfET bots title their channels `🟢 et: (5) - et_beach`, and that is the
 * shape operators recognise, so the label is derived from the game rather than
 * the (often long) server name. When a server name is available the heading
 * uses it instead (see `statusChannelName`), falling back to this label.
 */
export function statusChannelLabel(gameSlug: string | null | undefined, gameName: string | null | undefined): string {
  if (gameSlug === "wolfenstein-et") return "ET";
  // Split on punctuation as well as spaces, so "Counter-Strike 2" reads as
  // "counter" and not "counterstrik".
  const first = (gameName ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] ?? "";
  return first.slice(0, 12) || DEFAULT_CHANNEL_LABEL;
}

/**
 * Channel name status: 🟢 whenever the server is up (any player count),
 * 🔴 when it is down. The original WolfET bot turned the dot orange when
 * the server was online but empty; operators found that ambiguous, so the
 * dot means *up* or *down* — the player count is right next to it.
 *
 * The name carries the *server's* name as well as the live information, so
 * a channel reads `🟢 my-server: (5) - et_beach` rather than a bare game
 * label. `label` is the fallback used when the server name is unusable (or
 * not supplied, as the pure tests do).
 *
 * Discord caps channel names at 100 code points. A long server name is
 * shortened so the status, player count and map are never pushed out; the
 * map is capped first because it is the least important part of the heading.
 */
export function statusChannelName(view: {
  serverName?: string | null;
  online: boolean;
  players?: number;
  map?: string;
}, label = "ET"): string {
  const name =
    sanitizeChannelName(view.serverName) ||
    sanitizeChannelName(label) ||
    DEFAULT_CHANNEL_LABEL;
  if (!view.online) return fitChannelName(`🔴 ${name}: Server Offline`);
  // Unknown count (query port unreachable) is shown as "?" rather than the
  // misleading "(0)".
  const count = view.players !== undefined ? `(${view.players})` : "(?)";
  const map = clampCodePoints(sanitizeChannelName(view.map) || "unknown-map", 48);
  const head = "🟢 ";
  const tail = `: ${count} - ${map}`;
  const remaining =
    MAX_CHANNEL_NAME_LENGTH - [...head].length - [...tail].length;
  const fitted = clampCodePoints(name, Math.max(remaining, 1)).trim() || name.slice(0, 1);
  return fitChannelName(`${head}${fitted}${tail}`);
}

// ─────────────────────────────────────────────────────────────────────────────
//  IP channel — a second channel per server whose name IS the server's IP
//
//  The status channel answers "is it up and who is playing". Players joining
//  need the address, and a channel named `1.2.3.4:25565` is both a label in
//  the channel list and the easiest thing in Discord to copy. Its topic
//  carries the server name, game and query port so the context is not lost.
// ─────────────────────────────────────────────────────────────────────────────

/** The public address a player connects to, or null when none is configured. */
export function serverConnectAddress(server: {
  ipv4?: string | null;
  ipv6?: string | null;
  port?: number | null;
  /** Fallback host (e.g. the node's hostname) when no public IP is stored. */
  host?: string | null;
}): string | null {
  const v4 = (server.ipv4 ?? "").trim();
  const v6 = (server.ipv6 ?? "").trim();
  const host = (server.host ?? "").trim();
  let hostPart: string | null = null;
  // "0.0.0.0" is the create-flow default for "bind on all interfaces" — it is
  // not an address anyone can connect to.
  if (v4 && v4 !== "0.0.0.0" && v4 !== "::") hostPart = v4;
  else if (v6 && v6 !== "::" && v6 !== "0.0.0.0") {
    hostPart = v6.includes(":") ? `[${v6}]` : v6;
  } else if (host && host !== "localhost" && host !== "127.0.0.1" && host !== "0.0.0.0") {
    hostPart = host;
  }
  if (!hostPart) return null;
  return server.port ? `${hostPart}:${server.port}` : hostPart;
}

/** The channel name that carries the server's IP (and port). */
export function ipChannelName(server: {
  ipv4?: string | null;
  ipv6?: string | null;
  port?: number | null;
  host?: string | null;
}): string | null {
  const address = serverConnectAddress(server);
  return address ? truncateChannelName(address) : null;
}

/** The channel topic: the context the name cannot hold. Capped to 1024 chars. */
export function ipChannelTopic(server: {
  name?: string | null;
  gameName?: string | null;
  ipv4?: string | null;
  ipv6?: string | null;
  port?: number | null;
  queryPort?: number | null;
  host?: string | null;
}): string {
  const address = serverConnectAddress(server) ?? "no public address configured";
  const parts = [`Connection info for ${server.name || "server"}`];
  if (server.gameName) parts.push(server.gameName);
  parts.push(`Address: ${address}`);
  if (server.queryPort) parts.push(`Query port: ${server.queryPort}`);
  return clampCodePoints(parts.join(" · "), 1024);
}

/**
 * Create the IP channel for a server. No webhook is created: this channel is
 * reference information, and every notification already goes to the status
 * channel. Returns `ok: false` (never throws) when no public address exists
 * or Discord refuses the call.
 */
export async function provisionIpChannel(
  cfg: BotConfig,
  server: {
    name: string;
    gameName?: string | null;
    ipv4?: string | null;
    ipv6?: string | null;
    port: number;
    queryPort?: number | null;
    host?: string | null;
  }
): Promise<ProvisionResult> {
  const name = ipChannelName(server);
  if (!name) {
    return {
      ok: false,
      skipped: true,
      error: "No public IP address is configured for this server, so an IP channel cannot be created",
    };
  }

  const channel = await discordApi(cfg, `/guilds/${encodeURIComponent(cfg.guildId)}/channels`, {
    method: "POST",
    body: JSON.stringify({
      name,
      type: 0, // GUILD_TEXT
      topic: ipChannelTopic(server),
      ...(cfg.categoryId ? { parent_id: cfg.categoryId } : {}),
    }),
  });
  if (!channel.ok) return { ok: false, error: channel.error };

  const channelId = String(channel.data.id ?? "");
  if (!channelId) return { ok: false, error: "Discord did not return a channel id" };
  return { ok: true, channelId, channelName: name };
}

/**
 * Rename and re-topic an existing IP channel after the server's address,
 * port, query port or name changed. Same Discord rename budget as the status
 * heading; callers apply it when the server is edited, not on a timer.
 */
export async function updateIpChannel(
  cfg: BotConfig,
  channelId: string,
  server: {
    name: string;
    gameName?: string | null;
    ipv4?: string | null;
    ipv6?: string | null;
    port: number;
    queryPort?: number | null;
    host?: string | null;
  }
): Promise<ProvisionResult> {
  if (!/^\d{5,25}$/.test(channelId)) return { ok: false, error: "Invalid channel id" };
  const name = ipChannelName(server);
  if (!name) {
    return {
      ok: false,
      skipped: true,
      error: "No public IP address is configured for this server, so the IP channel cannot be renamed",
    };
  }
  const res = await discordApi(cfg, `/channels/${encodeURIComponent(channelId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name, topic: ipChannelTopic(server) }),
  });
  return res.ok
    ? { ok: true, channelId, channelName: name }
    : { ok: false, error: res.error };
}

/**
 * Whether a channel the panel recorded still exists in Discord.
 *
 * Someone deleting a channel by hand leaves the panel holding a stale id and
 * a webhook that silently 404s on every send — webhook delivery deliberately
 * never throws, so nothing surfaces the breakage. The backfill uses this to
 * detect and repair that case.
 *
 * A 404 is a definite "gone". Any other failure (bad token, rate limit,
 * network) is reported as `unknown` so the caller can skip the server rather
 * than destroy a channel that is probably fine.
 */
export async function channelExists(
  cfg: BotConfig,
  channelId: string
): Promise<{ exists: boolean; unknown?: boolean; error?: string }> {
  const res = await discordApi(cfg, `/channels/${encodeURIComponent(channelId)}`);
  if (res.ok) return { exists: true };
  // discordApi maps 404 to this message for both guilds and channels.
  if (/not found/i.test(res.error)) return { exists: false };
  return { exists: false, unknown: true, error: res.error };
}
