import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { gameServers, gameDefinitions, nodes, users } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { allowServerPorts } from "@/lib/firewall";
import { eq, sql } from "drizzle-orm";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { apiError } from "@/lib/api-error";
import { allocateServerPorts, withinServerQuota } from "@/lib/server-lifecycle";
import { createLogger } from "@/lib/logger";
import { validateModVariable } from "@/lib/custom-mods";
import { oncePerProcess } from "@/lib/once-per-process";

const log = createLogger("servers");

/**
 * Pre-notes/tags installs lack these columns. Added once per process: this
 * GET is polled by every open dashboard, and an ALTER takes an exclusive lock
 * on game_servers even when the column is already there.
 */
const ensureServerColumns = oncePerProcess(async () => {
  await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS notes TEXT`);
  await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS tags JSONB`);
});

export async function GET(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await hasPermission(auth.userId, "servers.view", auth.keyScope))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  try {
    // Pre-notes installs lack the column; add it lazily so the select works.
    try {
      await ensureServerColumns();
    } catch { /* best-effort */ }

    const query = db
      .select({
        id: gameServers.id,
        name: gameServers.name,
        userId: gameServers.userId,
        playerAlertThreshold: gameServers.playerAlertThreshold,
        ipv4: gameServers.ipv4,
        ipv6: gameServers.ipv6,
        port: gameServers.port,
        queryPort: gameServers.queryPort,
        status: gameServers.status,
        autoRestart: gameServers.autoRestart,
        autoStart: gameServers.autoStart,
        discordWebhook: gameServers.discordWebhook,
        discordNotifyPlayers: gameServers.discordNotifyPlayers,
        statusPublic: gameServers.statusPublic,
        notes: gameServers.notes,
        tags: gameServers.tags,
        nodeId: gameServers.nodeId,
        pid: gameServers.pid,
        expiresAt: gameServers.expiresAt,
        lastStarted: gameServers.lastStarted,
        createdAt: gameServers.createdAt,
        gameName: gameDefinitions.name,
        gameSlug: gameDefinitions.slug,
        gameIcon: gameDefinitions.iconEmoji,
        nodeName: nodes.name,
        nodeHostname: nodes.hostname,
      })
      .from(gameServers)
      .leftJoin(gameDefinitions, eq(gameServers.gameId, gameDefinitions.id))
      .leftJoin(nodes, eq(gameServers.nodeId, nodes.id))
      .$dynamic();

    const sharedSet = new Set<number>();
    if (auth.role !== "admin") {
      const { sharedServerIdsFor } = await import("@/lib/server-collab");
      const { or, inArray } = await import("drizzle-orm");
      const sharedIds = await sharedServerIdsFor(auth.userId);
      sharedIds.forEach((id) => sharedSet.add(id));
      query.where(
        sharedIds.length > 0
          ? or(eq(gameServers.userId, auth.userId), inArray(gameServers.id, sharedIds))
          : eq(gameServers.userId, auth.userId)
      );
    }

    const servers = await query;
    return NextResponse.json({
      servers: servers.map((srv) => ({ ...srv, sharedWithMe: sharedSet.has(srv.id) })),
    });
  } catch (e) {
    log.exception("failed to list servers", e);
    return NextResponse.json({ servers: [] });
  }
}

export async function POST(req: NextRequest) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await hasPermission(auth.userId, "servers.create", auth.keyScope))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  try {
    const body = await req.json();
    const { name, gameId, nodeId, port, ipv4, ipv6, installPath: _installPath, discordWebhook } = body;

    if (!name || !gameId || !port || !nodeId) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    // Enforce the per-user server quota. It is stored on the user, editable by
    // an admin with users.limits and displayed in the UI as "3/5", but nothing
    // ever checked it, so it was advisory only. Admins are exempt.
    if (auth.role !== "admin") {
      const [owner] = await db
        .select({ maxServers: users.maxServers })
        .from(users)
        .where(eq(users.id, auth.userId))
        .limit(1);
      const [{ count: ownedCount } = { count: 0 }] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(gameServers)
        .where(eq(gameServers.userId, auth.userId));
      if (!withinServerQuota(ownedCount, owner?.maxServers)) {
        return NextResponse.json(
          { error: `Server limit reached (${ownedCount}/${owner?.maxServers}). Contact an administrator to raise it.` },
          { status: 403 }
        );
      }
    }

    const [game] = await db
      .select({ slug: gameDefinitions.slug, name: gameDefinitions.name, iconEmoji: gameDefinitions.iconEmoji })
      .from(gameDefinitions)
      .where(eq(gameDefinitions.id, Number(gameId)))
      .limit(1);
    if (!game) {
      return NextResponse.json({ error: "Selected game not found" }, { status: 404 });
    }

    const modError = validateModVariable(game.slug, { ...(body.config && typeof body.config === "object" ? body.config : {}), ...(body.variables && typeof body.variables === "object" ? body.variables : {}) });
    if (modError) return NextResponse.json({ error: modError }, { status: 400 });

    const [node] = await db
      .select({ isLocal: nodes.isLocal, gameServerPath: nodes.gameServerPath, maintenanceMode: nodes.maintenanceMode, ipv4: nodes.ipv4, ipv6: nodes.ipv6, hostname: nodes.hostname })
      .from(nodes)
      .where(eq(nodes.id, Number(nodeId)))
      .limit(1);
    if (!node) {
      return NextResponse.json({ error: "Selected node not found" }, { status: 404 });
    }
    if (node.maintenanceMode) {
      return NextResponse.json(
        { error: "That node is in maintenance mode — new servers cannot be placed on it. Pick another node." },
        { status: 400 }
      );
    }

    // Base path comes from the node. Local non-root installs should avoid /opt.
    let basePath = node.gameServerPath || "/home/gameservers";
    const isRootUser = process.getuid?.() === 0;
    if (node.isLocal && !isRootUser && basePath.startsWith("/opt/gameservers")) {
      basePath = join(/* turbopackIgnore: true */ homedir() || "/home", "gameservers");
    }

    // Every new server gets its own unique folder, even if a previous server used the same path name.
    const existing = await db.select({ installPath: gameServers.installPath }).from(gameServers);
    const reservedPaths = existing.map((s) => s.installPath);
    const { buildUniqueServerPath } = await import("@/lib/server-path");
    const finalInstallPath = await buildUniqueServerPath(basePath, game.slug, name, reservedPaths);

    // Pre-create the directory for local nodes so the folder exists immediately.
    if (node.isLocal) {
      await mkdir(finalInstallPath, { recursive: true }).catch(() => {});
    }

    // Validate ports before they reach the database and the ufw command line.
    // Number() alone let NaN, negatives, decimals and >65535 straight through.
    const nodeServers = await db
      .select({ port: gameServers.port, queryPort: gameServers.queryPort, rconPort: gameServers.rconPort })
      .from(gameServers)
      .where(eq(gameServers.nodeId, Number(nodeId)));
    const takenPorts = nodeServers.flatMap((s) =>
      [s.port, s.queryPort, s.rconPort].filter((n): n is number => typeof n === "number")
    );

    const portCheck = allocateServerPorts(
      { port, queryPort: body.queryPort, rconPort: body.rconPort },
      takenPorts
    );
    if (portCheck.error !== null || portCheck.ports === null) {
      return NextResponse.json({ error: portCheck.error }, { status: 400 });
    }
    const serverPort = portCheck.ports.port;
    const serverQueryPort = portCheck.ports.queryPort ?? serverPort + 1;
    const serverRconPort = portCheck.ports.rconPort;
    const serverVariables: Record<string, unknown> =
      body.variables && typeof body.variables === "object" && !Array.isArray(body.variables)
        ? { ...body.variables }
        : {};
    // Presets may carry stale core values; always bind template variables to
    // the ports actually allocated for this row.
    serverVariables.PORT = String(serverPort);
    serverVariables.QUERY_PORT = String(serverQueryPort);

    // Re-check the quota atomically. The check above produces a good error
    // message but races: several concurrent requests each read the same count,
    // each decide there is room, and each insert. Five parallel requests
    // reproducibly exceeded a limit of 2. Counting inside the writing
    // statement closes the window.
    if (auth.role !== "admin") {
      const guard = await db.execute(sql`
        SELECT 1 WHERE (
          (SELECT COALESCE(max_servers, 0) FROM users WHERE id = ${auth.userId}) <= 0
          OR (SELECT count(*) FROM game_servers WHERE user_id = ${auth.userId})
             < (SELECT COALESCE(max_servers, 0) FROM users WHERE id = ${auth.userId})
        )
      `);
      if (guard.rows.length === 0) {
        return NextResponse.json(
          { error: "Server limit reached. Contact an administrator to raise it." },
          { status: 403 }
        );
      }
    }

    const [server] = await db
      .insert(gameServers)
      .values({
        name,
        gameId: Number(gameId),
        nodeId: nodeId ? Number(nodeId) : null,
        port: serverPort,
        queryPort: serverQueryPort,
        rconPort: serverRconPort,
        ipv4: ipv4 || "0.0.0.0",
        ipv6: ipv6 || null,
        installPath: finalInstallPath,
        userId: auth.userId,
        status: "stopped", 
        config: body.config || {},
        variables: serverVariables,
        discordWebhook: discordWebhook || null,
        discordNotifyStart: body.discordNotifyStart ?? true,
        discordNotifyStop: body.discordNotifyStop ?? true,
        discordNotifyRestart: body.discordNotifyRestart ?? true,
        discordNotifyCrash: body.discordNotifyCrash ?? true,
        discordNotifyPlayers: body.discordNotifyPlayers ?? true,
      })
      .returning();

    // Open firewall ports for the new server (best-effort, non-blocking)
    allowServerPorts(server.id, name, {
      port: serverPort,
      queryPort: serverQueryPort,
      rconPort: serverRconPort,
    }).catch((e) => console.warn("[firewall] Failed to open ports:", e));

    // ── Provision a Discord channel for this server ──────────────────────────
    // Only when a bot is configured and auto-channel is on, and only when the
    // server does not already carry its own webhook. Failure is reported to the
    // caller but never fails the creation: the server exists and is usable.
    let discord: { channel?: string; ipChannel?: string; ipError?: string; error?: string } | undefined;
    if (!discordWebhook) {
      try {
        const { getDiscordSettings } = await import("@/lib/discord-settings");
        const cfg = await getDiscordSettings();

        if (cfg.autoChannel && cfg.botToken && cfg.guildId) {
          const { provisionDiscordChannels } = await import("@/lib/discord-channels");
          const result = await provisionDiscordChannels(
            { token: cfg.botToken, guildId: cfg.guildId, categoryId: cfg.categoryId || null },
            {
              name,
              gameName: game?.name ?? null,
              ipv4: ipv4 || null,
              ipv6: ipv6 || null,
              port: serverPort,
              queryPort: serverQueryPort,
              // The node's hostname is the fallback address when the server
              // has no public IP configured (the create flow defaults to
              // 0.0.0.0, which is a bind address, not a connection address).
              host: node?.ipv4 || node?.hostname || null,
            },
            { prefix: cfg.channelPrefix, serverId: server.id }
          );

          if (result.ok && result.webhookUrl) {
            // Store the generated webhook so every later notification uses the
            // ordinary webhook path and costs no further bot API calls.
            server.discordWebhook = result.webhookUrl;
            server.discordChannelId = result.channelId ?? null;
            discord = { channel: result.channelName, ipChannel: result.ipChannelName, error: result.ipError };

            const { notifyServerCreated } = await import("@/lib/discord");
            const { maxPlayersFrom } = await import("@/lib/players");
            await notifyServerCreated(
              result.webhookUrl,
              name,
              game?.name || "Unknown",
              game?.iconEmoji || "🎮",
              ipv4 || null,
              ipv6 || null,
              serverPort,
              {
                serverStatus: "offline",
                playerCount: 0,
                maxPlayers: maxPlayersFrom(body.variables, body.config),
              }
            ).catch(() => {});
          } else {
            discord = { error: result.error };
            console.warn(`[discord] channel provisioning failed for "${name}": ${result.error}`);
          }
        }
      } catch (e: unknown) {
        // Never let Discord break server creation.
        discord = { error: e instanceof Error ? e.message : "Discord provisioning failed" };
        console.warn("[discord] provisioning threw:", discord.error);
      }
    }

    return NextResponse.json({ server, discord }, { status: 201 });
  } catch (e: unknown) {
    return apiError(e, "Unknown error", 500);
  }
}
