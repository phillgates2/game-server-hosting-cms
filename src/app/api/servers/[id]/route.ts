import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { gameServers, gameDefinitions, nodes, scheduledTasks, serverMetrics, playerSamples, serverChanges, serverCollaborators, serverEvents, serverIdleState, serverUptimeHistory } from "@/db/schema";
import { getCurrentUser } from "@/lib/auth";
import { hasPermission } from "@/lib/permissions";
import { sendDiscordWebhook, resolveWebhookUrl } from "@/lib/discord";
import { allowServerPorts, denyServerPorts, updateServerPorts } from "@/lib/firewall";
import { eq, and, ne, sql } from "drizzle-orm";
import { rm } from "node:fs/promises";
import { resolve, relative } from "node:path";
import { apiError } from "@/lib/api-error";
import { pickServerPatch, validatePorts, normalizeServerNotes } from "@/lib/server-lifecycle";
import { normalizeServerTags } from "@/lib/server-tags";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopProcess(pid: number) {
  try {
    process.kill(pid, "SIGTERM");
    setTimeout(() => {
      try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
    }, 5000);
  } catch {
    // ignore
  }
}

function isSafeToDeleteFolder(installPath: string, nodeBasePath: string | null) {
  const installResolved = resolve(installPath);
  const baseResolved = nodeBasePath ? resolve(nodeBasePath) : null;

  // Never allow deleting these dangerous roots
  const forbidden = new Set([
    "/",
    "/home",
    "/home/admin",
    "/opt",
    "/opt/gameservers",
    "/tmp",
    "/tmp/gameservers",
  ]);

  if (forbidden.has(installResolved)) return false;
  if (!baseResolved) return false;
  if (installResolved === baseResolved) return false;

  // Must be inside the node's configured game server path
  const rel = relative(baseResolved, installResolved);
  if (rel.startsWith("..") || rel === "") return false;

  return true;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await hasPermission(auth.userId, "servers.view", auth.keyScope))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  try {
    const { id } = await params;
    const [server] = await db
      .select({
        id: gameServers.id,
        name: gameServers.name,
        userId: gameServers.userId,
        ipv4: gameServers.ipv4,
        ipv6: gameServers.ipv6,
        port: gameServers.port,
        status: gameServers.status,
        pid: gameServers.pid,
        config: gameServers.config,
        installPath: gameServers.installPath,
        autoRestart: gameServers.autoRestart,
        discordWebhook: gameServers.discordWebhook,
        createdAt: gameServers.createdAt,
        gameName: gameDefinitions.name,
        gameSlug: gameDefinitions.slug,
        gameIcon: gameDefinitions.iconEmoji,
        installScript: gameDefinitions.installScript,
        startCommand: gameDefinitions.startCommand,
        defaultConfig: gameDefinitions.defaultConfig,
      })
      .from(gameServers)
      .leftJoin(gameDefinitions, eq(gameServers.gameId, gameDefinitions.id))
      .where(eq(gameServers.id, Number(id)))
      .limit(1);

    if (!server) return NextResponse.json({ error: "Not found" }, { status: 404 });

    if (auth.role !== "admin" && server.userId !== auth.userId) {
      const { getCollaboratorRole } = await import("@/lib/server-collab");
      const collabRole = await getCollaboratorRole(server.id, auth.userId);
      if (!collabRole) return NextResponse.json({ error: "Not found" }, { status: 404 });
      // Shared users may inspect but never see the webhook secret.
      server.discordWebhook = null;
    }
    return NextResponse.json({ server });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await hasPermission(auth.userId, "servers.edit", auth.keyScope))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  try {
    const { id } = await params;
    const body = await req.json();

    const [current] = await db
      .select({
        name: gameServers.name,
        status: gameServers.status,
        ipv4: gameServers.ipv4,
        ipv6: gameServers.ipv6,
        port: gameServers.port,
        queryPort: gameServers.queryPort,
        rconPort: gameServers.rconPort,
        discordWebhook: gameServers.discordWebhook,
        autoRestart: gameServers.autoRestart,
        autoStart: gameServers.autoStart,
        maxRamMb: gameServers.maxRamMb,
        maxCpuPercent: gameServers.maxCpuPercent,
        statusPublic: gameServers.statusPublic,
        notes: gameServers.notes,
        tags: gameServers.tags,
        gameName: gameDefinitions.name,
        gameSlug: gameDefinitions.slug,
        variables: gameServers.variables,
        config: gameServers.config,
      })
      .from(gameServers)
      .leftJoin(gameDefinitions, eq(gameServers.gameId, gameDefinitions.id))
      .where(eq(gameServers.id, Number(id)))
      .limit(1);

    // Only client-writable columns. Spreading the raw body here let a caller
    // with servers.edit rewrite installPath (which the process route hands to
    // a shell script) or userId (which reassigns ownership).
    const { updates, rejected } = pickServerPatch(body);
    if (rejected.length) {
      return NextResponse.json(
        { error: `Unknown or read-only field(s): ${rejected.join(", ")}` },
        { status: 400 }
      );
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "No updatable fields provided" }, { status: 400 });
    }

    // Notes live on installs created before the column existed; add lazily.
    if (updates.notes !== undefined) {
      try {
        await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS notes TEXT`);
      } catch { /* best-effort: the column exists on fresh installs */ }
      const notes = normalizeServerNotes(updates.notes);
      if (!notes.ok) {
        return NextResponse.json({ error: notes.error }, { status: 400 });
      }
      updates.notes = notes.value;
    }

    // Tags share the lazy-upgrade story and need shape validation too.
    if (updates.tags !== undefined) {
      try {
        await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS tags JSONB`);
      } catch { /* best-effort */ }
      const tags = normalizeServerTags(updates.tags);
      if (!tags.ok) {
        return NextResponse.json({ error: tags.error }, { status: 400 });
      }
      updates.tags = tags.value ?? [];
    }

    // Player-alert threshold: integer 1-1000, or null/empty to disable.
    if (updates.playerAlertThreshold !== undefined) {
      try {
        await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS player_alert_threshold INTEGER`);
        await db.execute(sql`ALTER TABLE game_servers ADD COLUMN IF NOT EXISTS player_alert_above BOOLEAN DEFAULT FALSE`);
      } catch { /* best-effort */ }
      const { parsePlayerAlertThreshold } = await import("@/lib/player-alerts");
      const parsed = parsePlayerAlertThreshold(updates.playerAlertThreshold);
      if (updates.playerAlertThreshold !== null && updates.playerAlertThreshold !== "" && parsed === null) {
        return NextResponse.json({ error: "playerAlertThreshold must be a whole number between 1 and 1000 (or null to disable)" }, { status: 400 });
      }
      updates.playerAlertThreshold = parsed;
      if (parsed === null) {
        // Disarming also clears the edge-trigger state.
        updates.playerAlertAbove = false;
      }
    }

    // The allowlist controls which fields may be written, not what they may
    // contain: a port still has to be a real port. Only validate when one of
    // them is actually being changed.
    if (updates.port !== undefined || updates.queryPort !== undefined || updates.rconPort !== undefined) {
      const [existing] = await db
        .select({
          nodeId: gameServers.nodeId,
          port: gameServers.port,
          queryPort: gameServers.queryPort,
          rconPort: gameServers.rconPort,
        })
        .from(gameServers)
        .where(eq(gameServers.id, Number(id)))
        .limit(1);
      if (!existing) {
        return NextResponse.json({ error: "Server not found" }, { status: 404 });
      }

      // Other servers on the same node, excluding this one.
      const siblings = existing.nodeId
        ? await db
            .select({ port: gameServers.port, queryPort: gameServers.queryPort, rconPort: gameServers.rconPort })
            .from(gameServers)
            .where(and(eq(gameServers.nodeId, existing.nodeId), ne(gameServers.id, Number(id))))
        : [];
      const takenPorts = siblings.flatMap((s) =>
        [s.port, s.queryPort, s.rconPort].filter((n): n is number => typeof n === "number")
      );

      const portCheck = validatePorts(
        {
          port: updates.port ?? existing.port,
          queryPort: updates.queryPort ?? existing.queryPort,
          rconPort: updates.rconPort ?? existing.rconPort,
        },
        takenPorts
      );
      if (portCheck.error !== null || portCheck.ports === null) {
        return NextResponse.json({ error: portCheck.error }, { status: 400 });
      }
      updates.port = portCheck.ports.port;
      updates.queryPort = portCheck.ports.queryPort;
      updates.rconPort = portCheck.ports.rconPort;
    }

    // Field-level change history — best-effort, never blocks the write.
    try {
      const { diffServerPatch } = await import("@/lib/server-changes");
      const { serverChanges } = await import("@/db/schema");
      const changes = diffServerPatch(
        {
          name: current.name,
          status: current.status,
          ipv4: current.ipv4,
          ipv6: current.ipv6,
          port: current.port,
          queryPort: current.queryPort,
          rconPort: current.rconPort,
          discordWebhook: current.discordWebhook,
          autoRestart: current.autoRestart,
          autoStart: current.autoStart,
          maxRamMb: current.maxRamMb,
          maxCpuPercent: current.maxCpuPercent,
          statusPublic: current.statusPublic,
          notes: current.notes,
          tags: current.tags,
          variables: current.variables,
          config: current.config,
        },
        updates
      );
      if (changes.length > 0) {
        await db.execute(sql`CREATE TABLE IF NOT EXISTS server_changes (
          id SERIAL PRIMARY KEY,
          server_id INTEGER REFERENCES game_servers(id) NOT NULL,
          user_id INTEGER REFERENCES users(id),
          field VARCHAR(64) NOT NULL,
          from_value TEXT,
          to_value TEXT,
          created_at TIMESTAMP DEFAULT NOW() NOT NULL
        )`);
        await db.insert(serverChanges).values(
          changes.map((c) => ({
            serverId: Number(id),
            userId: auth.userId,
            field: c.field,
            fromValue: c.from,
            toValue: c.to,
          }))
        );
      }
    } catch { /* history is informational only */ }

    const [updated] = await db
      .update(gameServers)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(gameServers.id, Number(id)))
      .returning();

    // Update firewall rules if any port changed
    if (current) {
      const portChanged = (updates.port !== undefined && Number(updates.port) !== current.port)
        || (updates.queryPort !== undefined && Number(updates.queryPort) !== current.queryPort)
        || (updates.rconPort !== undefined && Number(updates.rconPort) !== current.rconPort);

      if (portChanged) {
        updateServerPorts(
          Number(id),
          updated.name,
          { port: current.port, queryPort: current.queryPort, rconPort: current.rconPort },
          { port: updated.port, queryPort: updated.queryPort, rconPort: updated.rconPort },
        ).catch((e) => console.warn("[firewall] Failed to update ports:", e));
      }
    }

    const updateHook = resolveWebhookUrl(current?.discordWebhook);
    if (updateHook && updates.status && updates.status !== current.status) {
      let event: "server_started" | "server_stopped" | "server_restarted" | null = null;
      if (updates.status === "running") event = "server_started";
      else if (updates.status === "stopped") event = "server_stopped";
      else if (updates.status === "restarting") event = "server_restarted";

      if (event) {
        // A manual status edit to "running" may report the live count; a move
        // to stopped/dead always shows zero and the red dot.
        const toRunning = updates.status === "running";
        const { probePlayers, maxPlayersFrom } = await import("@/lib/players");
        const probe = toRunning
          ? await probePlayers({
              gameSlug: current.gameSlug ?? "",
              host: current.ipv4 ?? "127.0.0.1",
              port: current.port,
              queryPort: current.queryPort,
              attempts: 1,
            })
          : null;
        await sendDiscordWebhook(updateHook, {
          serverName: current.name,
          gameName: current.gameName || "Unknown",
          ipv4: current.ipv4,
          ipv6: current.ipv6,
          port: current.port,
          event,
          message: `**${current.name}** status changed to ${updates.status}`,
          serverStatus: toRunning ? "online" : "offline",
          playerCount: toRunning ? probe?.players : 0,
          maxPlayers: probe?.maxPlayers ?? maxPlayersFrom(current.variables, current.config),
        }).catch(() => {});
      }
    }

    // Keep the IP channel in step with the server. Its name IS the address,
    // so an IP/port change has to rename it here; the status heading picks a
    // name change up on its own next tick.
    if (
      updated.discordIpChannelId &&
      (updates.name !== undefined ||
        updates.ipv4 !== undefined ||
        updates.ipv6 !== undefined ||
        updates.port !== undefined ||
        updates.queryPort !== undefined)
    ) {
      try {
        const { getBotConfig } = await import("@/lib/discord-settings");
        const cfg = await getBotConfig();
        if (cfg) {
          const [node] = updated.nodeId
            ? await db
                .select({ ipv4: nodes.ipv4, hostname: nodes.hostname })
                .from(nodes)
                .where(eq(nodes.id, updated.nodeId))
                .limit(1)
            : [];
          const { refreshIpChannel } = await import("@/lib/discord-channels");
          await refreshIpChannel(cfg, updated.discordIpChannelId, {
            name: updated.name,
            gameName: current?.gameName ?? null,
            ipv4: updated.ipv4,
            ipv6: updated.ipv6,
            port: updated.port,
            queryPort: updated.queryPort,
            host: node?.ipv4 || node?.hostname || null,
          });
        }
      } catch (e: unknown) {
        // A stale IP channel name is never worth failing a server edit over.
        console.warn("[discord] IP channel refresh failed:", e instanceof Error ? e.message : e);
      }
    }

    return NextResponse.json({ server: updated });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await getCurrentUser(req.headers);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await hasPermission(auth.userId, "servers.delete", auth.keyScope))) {
    return NextResponse.json({ error: "Permission denied" }, { status: 403 });
  }

  try {
    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    const deleteMode = body?.deleteMode === "db" ? "db" : "all";

    const [server] = await db
      .select({
        id: gameServers.id,
        userId: gameServers.userId,
        name: gameServers.name,
        status: gameServers.status,
        pid: gameServers.pid,
        installPath: gameServers.installPath,
        discordWebhook: gameServers.discordWebhook,
        discordChannelId: gameServers.discordChannelId,
        discordIpChannelId: gameServers.discordIpChannelId,
        port: gameServers.port,
        queryPort: gameServers.queryPort,
        rconPort: gameServers.rconPort,
        gameName: gameDefinitions.name,
        nodeIsLocal: nodes.isLocal,
        nodeBasePath: nodes.gameServerPath,
        nodeApiUrl: nodes.apiUrl,
        nodeApiKey: nodes.apiKey,
      })
      .from(gameServers)
      .leftJoin(gameDefinitions, eq(gameServers.gameId, gameDefinitions.id))
      .leftJoin(nodes, eq(gameServers.nodeId, nodes.id))
      .where(eq(gameServers.id, Number(id)))
      .limit(1);

    if (!server) return NextResponse.json({ error: "Server not found" }, { status: 404 });
    if (auth.role !== "admin" && server.userId !== auth.userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    // Stop process first if it is running locally.
    if (server.pid && isProcessAlive(server.pid)) {
      stopProcess(server.pid);
    }

    let filesDeleted = false;
    let filesDeleteSkippedReason: string | null = null;

    if (deleteMode === "db") {
      filesDeleteSkippedReason = "User selected DB-only deletion.";
    } else if (server.nodeIsLocal) {
      // Delete local folder directly, but only if the path is clearly safe.
      if (isSafeToDeleteFolder(server.installPath, server.nodeBasePath)) {
        try {
          await rm(server.installPath, { recursive: true, force: true });
          filesDeleted = true;
        } catch (e: unknown) {
          filesDeleteSkippedReason = e instanceof Error ? e.message : "Unknown file delete error";
        }
      } else {
        filesDeleteSkippedReason = `Refused to delete unsafe path: ${server.installPath}`;
      }
    } else if (server.nodeApiUrl) {
      // Remote deletion through node-agent API
      try {
        const res = await fetch(`${server.nodeApiUrl.replace(/\/$/, "")}/files/delete`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(server.nodeApiKey ? { "X-API-Key": server.nodeApiKey } : {}),
          },
          body: JSON.stringify({ path: server.installPath }),
        });
        if (res.ok) {
          filesDeleted = true;
        } else {
          const text = await res.text();
          filesDeleteSkippedReason = `Remote node API refused deletion: ${text}`;
        }
      } catch (e: unknown) {
        filesDeleteSkippedReason = e instanceof Error ? e.message : "Remote node delete failed";
      }
    } else {
      filesDeleteSkippedReason = "Remote node file deletion requires a node-agent API URL";
    }

    // Remove dependent rows first. Both scheduled_tasks and server_metrics
    // carry a plain REFERENCES with no ON DELETE, so Postgres defaults to
    // NO ACTION and refuses the delete (23503) the moment either exists.
    // Scheduling a restart therefore made a server permanently undeletable --
    // and because the files are removed above, the user lost their data and
    // still had the server listed.
    // One transaction: a failure partway through would strip a live server's
    // schedules and metrics history but leave the server itself listed.
    await db.transaction(async (tx) => {
      // Every FK child of game_servers must go first — the FKs carry no ON
      // DELETE, so a missed table turns deletion into a 500. (Stage 46: six
      // tables were missed — any server with history data could not be
      // deleted at all.)
      await tx.delete(scheduledTasks).where(eq(scheduledTasks.serverId, Number(id)));
      await tx.delete(serverMetrics).where(eq(serverMetrics.serverId, Number(id)));
      await tx.delete(playerSamples).where(eq(playerSamples.serverId, Number(id)));
      await tx.delete(serverChanges).where(eq(serverChanges.serverId, Number(id)));
      await tx.delete(serverCollaborators).where(eq(serverCollaborators.serverId, Number(id)));
      await tx.delete(serverEvents).where(eq(serverEvents.serverId, Number(id)));
      await tx.delete(serverIdleState).where(eq(serverIdleState.serverId, Number(id)));
      await tx.delete(serverUptimeHistory).where(eq(serverUptimeHistory.serverId, Number(id)));
      await tx.delete(gameServers).where(eq(gameServers.id, Number(id)));
    });

    // Remove firewall rules for the deleted server (best-effort)
    denyServerPorts({
      port: server.port,
      queryPort: server.queryPort,
      rconPort: server.rconPort,
    }).catch((e) => console.warn("[firewall] Failed to remove ports:", e));

    const deleteHook = resolveWebhookUrl(server.discordWebhook);
    if (deleteHook) {
      await sendDiscordWebhook(deleteHook, {
        serverName: server.name,
        gameName: server.gameName || "Unknown",
        port: server.port,
        event: "server_deleted",
        message: `**${server.name}** has been deleted.${filesDeleted ? " Server files were removed." : ""}`,
        serverStatus: "offline",
        playerCount: 0,
      }).catch(() => {});
    }

    // Tidy up the Discord channels the panel created for this server. Only
    // ones we provisioned are removed - a channel the operator made by hand
    // has no stored id and is left alone.
    if (server.discordChannelId || server.discordIpChannelId) {
      try {
        const { getBotConfig } = await import("@/lib/discord-settings");
        const cfg = await getBotConfig();
        if (cfg) {
          const { deleteServerChannels } = await import("@/lib/discord-channels");
          await deleteServerChannels(cfg, {
            channelId: server.discordChannelId,
            ipChannelId: server.discordIpChannelId,
          });
        }
      } catch (e: unknown) {
        console.warn("[discord] channel cleanup failed:", e instanceof Error ? e.message : e);
      }
    }

    return NextResponse.json({ ok: true, filesDeleted, filesDeleteSkippedReason });
  } catch (e: unknown) {
    return apiError(e, "Unknown", 500);
  }
}
