/**
 * Database-facing Discord channel helpers.
 *
 * The panel provisions two channels per game server:
 *
 *   1. the status channel — receives notifications (via a webhook stored on
 *      the server row) and carries the 🟢/🔴 + player count + map in its name;
 *   2. the IP channel — a second, informational channel whose name is the
 *      server's address (`1.2.3.4:25565`) so players can copy it, with the
 *      server name, game and query port in the topic.
 *
 * The pure HTTP helpers live in `discord.ts`; this module owns the database
 * columns and the cleanup paths, so routes do not each repeat the same
 * select/update logic.
 */

import { db } from "@/db";
import { gameServers } from "@/db/schema";
import { eq, sql } from "drizzle-orm";
import { oncePerProcess } from "./once-per-process";
import {
  channelExists,
  deleteChannel,
  provisionIpChannel,
  provisionServerChannel,
  updateIpChannel,
  type BotConfig,
} from "./discord";

/** A server as the channel helpers need it. `host` is a fallback address. */
export interface DiscordChannelServer {
  name: string;
  gameName?: string | null;
  ipv4?: string | null;
  ipv6?: string | null;
  port: number;
  queryPort?: number | null;
  /** Node hostname / public address used when the server has no usable IP. */
  host?: string | null;
}

/**
 * Pre-IP-channel installs lack `discord_ip_channel_id`. Added once per
 * process (an ALTER takes an exclusive lock even when the column exists).
 */
const ensureDiscordChannelColumns = oncePerProcess(async () => {
  await db.execute(
    sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS discord_channel_id TEXT`
  );
  await db.execute(
    sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS discord_ip_channel_id TEXT`
  );
});

/** Make sure both channel columns exist; best-effort like other lazy upgrades. */
export async function ensureDiscordChannelsSchema(): Promise<void> {
  await ensureDiscordChannelColumns();
}

export interface ProvisionChannelsResult {
  ok: boolean;
  channelId?: string;
  channelName?: string;
  webhookUrl?: string;
  /** The IP channel created alongside the status channel, if one could be. */
  ipChannelId?: string;
  ipChannelName?: string;
  /** True when there was no public address, so no IP channel was attempted. */
  ipSkipped?: boolean;
  ipError?: string;
  error?: string;
}

/**
 * Create both channels for a server and persist their ids + webhook.
 *
 * The status channel is the essential one (it carries notifications); the IP
 * channel is best-effort. A server with no public IP still gets its status
 * channel — only the IP channel is skipped, and `ipError` says why.
 */
export async function provisionDiscordChannels(
  cfg: BotConfig,
  server: DiscordChannelServer,
  opts: { prefix?: string; serverId?: number } = {}
): Promise<ProvisionChannelsResult> {
  const main = await provisionServerChannel(cfg, server.name, {
    prefix: opts.prefix,
  });
  if (!main.ok || !main.channelId || !main.webhookUrl) {
    return { ...main };
  }

  const ip = await provisionIpChannel(cfg, server);
  const ipChannelId = ip.ok ? ip.channelId : undefined;
  const ipChannelName = ip.ok ? ip.channelName : undefined;
  const ipSkipped = ip.ok ? undefined : Boolean(ip.skipped);
  const ipError = ip.ok ? undefined : ip.error;

  if (opts.serverId !== undefined) {
    await db
      .update(gameServers)
      .set({
        discordWebhook: main.webhookUrl,
        discordChannelId: main.channelId,
        ...(ipChannelId ? { discordIpChannelId: ipChannelId } : {}),
        updatedAt: new Date(),
      })
      .where(eq(gameServers.id, opts.serverId));
  }

  return { ...main, ipChannelId, ipChannelName, ipSkipped, ipError };
}

/**
 * Ensure an existing panel-owned channel has its IP channel. Used by the
 * backfill for servers created before IP channels existed. Returns
 * `skipped` when the server has no panel-owned channel or no usable address.
 */
export async function ensureIpChannel(
  cfg: BotConfig,
  server: DiscordChannelServer,
  opts: { serverId: number; ipChannelId: string | null; hasPanelChannel: boolean }
): Promise<{
  status: "created" | "recreated" | "ok" | "skipped" | "failed";
  ipChannelId?: string;
  ipChannelName?: string;
  detail?: string;
}> {
  if (!opts.hasPanelChannel) {
    return { status: "skipped", detail: "No panel-owned channel to pair with" };
  }

  if (opts.ipChannelId) {
    const check = await channelExists(cfg, opts.ipChannelId);
    if (check.unknown) {
      return { status: "skipped", detail: `Could not verify the IP channel: ${check.error}` };
    }
    if (check.exists) return { status: "ok", ipChannelId: opts.ipChannelId };

    // The channel was deleted in Discord — re-create it under the same server.
    const recreated = await provisionIpChannel(cfg, server);
    if (!recreated.ok || !recreated.channelId) {
      return { status: "failed", detail: recreated.error ?? "Could not re-create the IP channel" };
    }
    await db
      .update(gameServers)
      .set({ discordIpChannelId: recreated.channelId, updatedAt: new Date() })
      .where(eq(gameServers.id, opts.serverId));
    return {
      status: "recreated",
      ipChannelId: recreated.channelId,
      ipChannelName: recreated.channelName,
    };
  }

  const created = await provisionIpChannel(cfg, server);
  if (!created.ok || !created.channelId) {
    if (created.skipped) return { status: "skipped", detail: created.error };
    return { status: "failed", detail: created.error ?? "Could not create the IP channel" };
  }
  await db
    .update(gameServers)
    .set({ discordIpChannelId: created.channelId, updatedAt: new Date() })
    .where(eq(gameServers.id, opts.serverId));
  return {
    status: "created",
    ipChannelId: created.channelId,
    ipChannelName: created.channelName,
  };
}

/** Rename/re-topic an existing IP channel after the server was edited. */
export async function refreshIpChannel(
  cfg: BotConfig,
  ipChannelId: string,
  server: DiscordChannelServer
): Promise<{ ok: boolean; name?: string; error?: string }> {
  const res = await updateIpChannel(cfg, ipChannelId, server);
  return { ok: res.ok, name: res.channelName, error: res.error };
}

/** Delete every Discord channel the panel provisioned for a server. */
export async function deleteServerChannels(
  cfg: BotConfig,
  ids: { channelId?: string | null; ipChannelId?: string | null }
): Promise<{ deleted: number; errors: string[] }> {
  const errors: string[] = [];
  let deleted = 0;
  for (const id of [ids.channelId, ids.ipChannelId]) {
    if (!id) continue;
    const res = await deleteChannel(cfg, id);
    if (res.ok) deleted += 1;
    else if (res.error) errors.push(res.error);
  }
  return { deleted, errors };
}
