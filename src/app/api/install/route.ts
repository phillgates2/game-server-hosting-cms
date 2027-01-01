import { NextRequest, NextResponse } from "next/server";
import path from "node:path";
import { db, pool } from "@/db";
import { installLog, settings, users, forumCategories, roles } from "@/db/schema";
import { hashPassword } from "@/lib/auth";
import { getCurrentUser } from "@/lib/auth";
import { gameTemplates } from "@/db/seeds";
import { DEFAULT_ROLES, hasPermission } from "@/lib/permissions";
import { eq, sql } from "drizzle-orm";
import { apiError } from "@/lib/api-error";
import { changeInstallDatabasePassword, databasePasswordChange } from "@/lib/install-database";
import { installErrorMessage } from "@/lib/install-error";
import { checkPassword } from "@/lib/user-fields";

export async function GET() {
  try {
    const rows = await db.select().from(settings).where(eq(settings.key, "installed")).limit(1);
    const installed = rows.length > 0 && rows[0].value === "true";
    let logs: Array<{ id: number; step: string; status: string; message: string | null }> = [];
    try {
      logs = await db
        .select({ id: installLog.id, step: installLog.step, status: installLog.status, message: installLog.message })
        .from(installLog);
    } catch {
      // table may not exist yet
    }
    return NextResponse.json({ installed, logs });
  } catch {
    // A database outage is NOT "not installed".
    //
    // This used to answer `{ installed: false }` with a 200 whenever the query
    // failed, so a panel whose database was briefly down showed the install
    // wizard — offering to claim a panel that already had accounts and servers.
    // The failure now has its own status, and the shell shows a retry screen
    // instead of the wizard. The body still carries `installed: null` so an
    // older client cannot mistake it for a negative answer.
    return NextResponse.json(
      {
        installed: null,
        error:
          "The panel could not read its install state — the database is unavailable.",
        logs: [],
      },
      { status: 503 }
    );
  }
}

export async function POST(req: NextRequest) {
  let stage = "pre-install checks";
  try {
    let alreadyInstalled = false;
    try {
      const installedRows = await db.select().from(settings).where(eq(settings.key, "installed")).limit(1);
      alreadyInstalled = installedRows.length > 0 && installedRows[0].value === "true";
    } catch {
      // settings table may not exist yet on first install — that's fine
    }

    if (alreadyInstalled) {
      const auth = await getCurrentUser(req.headers);
      if (!auth || !(await hasPermission(auth.userId, "panel.install", auth.keyScope))) {
        return NextResponse.json({ error: "Permission denied" }, { status: 403 });
      }
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Request body must be a JSON object" }, { status: 400 });
    }

    // CD-key gate for the installer itself: when the operator configured a
    // master key, a fresh install requires it. Without one there is nothing
    // to check, so first installs keep working exactly as before.
    if (!alreadyInstalled) {
      const { checkInstallAccessKey, PANEL_MASTER_KEY_ENV, PANEL_MASTER_KEY_MIN_LENGTH } = await import("@/lib/access-gate");
      const masterKey = process.env[PANEL_MASTER_KEY_ENV] ?? null;
      const gate = checkInstallAccessKey({
        masterKeyConfigured: masterKey !== null && masterKey.length >= PANEL_MASTER_KEY_MIN_LENGTH,
        masterKey,
        presented: (body as Record<string, unknown>).accessKey,
      });
      if (!gate.ok) {
        return NextResponse.json({ error: gate.reason }, { status: 403 });
      }
    }

    // ── License enforcement (fail closed) ─────────────────────────────────
    // Normal installations must present a key issued by the master panel.
    // The master panel itself runs with GSM_LICENSE_MODE=master.
    let licenseOutcomeOk = false;
    let licenseServerUsed: string | null = null;
    let licenseFingerprintUsed: string | null = null;
    let licenseModeUsed: "online" | "offline" | null = null;
    let licenseOfflineExpiresAt: number | null = null;
    if (!alreadyInstalled) {
      const {
        isLicenseMasterMode,
        licenseServerUrl,
        validateLicenseRemote,
        decideInstallLicenseExtended,
      } = await import("@/lib/license-client");
      // Master mode: env flag, OR the unified master key presented as the
      // license key itself (operator install, any time, any box).
      let masterMode = isLicenseMasterMode();
      if (!masterMode && typeof (body as Record<string, unknown>).licenseKey === "string") {
        try {
          const { verifyMasterKey } = await import("@/lib/master-key");
          masterMode = await verifyMasterKey((body as Record<string, unknown>).licenseKey);
        } catch { /* no settings yet */ }
      }
      const serverUrl = licenseServerUrl();
      const licenseKey = (body as Record<string, unknown>).licenseKey;
      const keyPresented = typeof licenseKey === "string" && licenseKey.trim().length > 0;

      let outcome: Awaited<ReturnType<typeof validateLicenseRemote>> = null;
      if (!masterMode && serverUrl && keyPresented) {
        const { hostname } = await import("node:os");
        const installHostname = hostname();
        const installPanelUrl = req.headers.get("origin") || req.headers.get("referer") || "";
        outcome = await validateLicenseRemote({
          serverUrl,
          key: String(licenseKey).trim(),
          hostname: installHostname,
          panelUrl: installPanelUrl,
        });
        licenseOutcomeOk = outcome?.ok === true;
        licenseServerUsed = serverUrl;
        if (licenseOutcomeOk) {
          // The heartbeat re-proves this activation later WITHOUT the key.
          const { licenseFingerprint } = await import("@/lib/licensing");
          licenseFingerprintUsed = await licenseFingerprint(installHostname, installPanelUrl);
        }
      }

      // Offline path: a pre-signed token + the master panel's public key,
      // either posted by the wizard or passed via .env by install.sh.
      const tokenFromBody = (body as Record<string, unknown>).licenseToken;
      const pubkeyFromBody = (body as Record<string, unknown>).licensePublicKey;
      const { LICENSE_OFFLINE_TOKEN_ENV, LICENSE_OFFLINE_PUBKEY_ENV, normalizePublicKeyPem } = await import("@/lib/license-client");
      const offlineToken =
        typeof tokenFromBody === "string" && tokenFromBody.trim()
          ? tokenFromBody.trim()
          : process.env[LICENSE_OFFLINE_TOKEN_ENV]?.trim() || "";
      const offlinePubkeyRaw =
        typeof pubkeyFromBody === "string" && pubkeyFromBody.trim()
          ? pubkeyFromBody.trim()
          : process.env[LICENSE_OFFLINE_PUBKEY_ENV]?.trim() || "";
      const offlineTokenPresented = offlineToken.length > 0 || typeof tokenFromBody === "string" && tokenFromBody.trim().length > 0;

      let offlineOutcome: { ok: boolean; reason?: string; expiresAtMs?: number } | null = null;
      if (offlineToken) {
        const publicPem = normalizePublicKeyPem(offlinePubkeyRaw);
        if (!publicPem) {
          offlineOutcome = { ok: false, reason: "An offline token was provided but no valid public key came with it." };
        } else {
          const { verifyOfflineToken } = await import("@/lib/license-client");
          const verified = await verifyOfflineToken({ token: offlineToken, publicKeyPem: publicPem, nowMs: Date.now() });
          offlineOutcome = { ok: verified.ok, reason: verified.reason, expiresAtMs: verified.payload?.expiresAtMs };
        }
      }

      const decision = decideInstallLicenseExtended({
        masterMode,
        serverConfigured: serverUrl !== null,
        onlineOutcome: outcome,
        keyPresented,
        offlineTokenPresented,
        offlineOutcome,
      });
      if (!decision.ok) {
        return NextResponse.json({ error: decision.reason }, { status: 402 });
      }
      if (decision.mode === "offline") {
        licenseModeUsed = "offline";
        licenseOfflineExpiresAt = offlineOutcome?.expiresAtMs ?? null;
      }
    }

    const { adminUsername, adminEmail, adminPassword, panelName, databasePassword } = body as {
      adminUsername?: string;
      adminEmail?: string;
      adminPassword?: string;
      panelName?: string;
      databasePassword?: string;
    };

    if (!adminUsername || !adminEmail || !adminPassword) {
      return NextResponse.json({ error: "Admin credentials required" }, { status: 400 });
    }

    // Same policy as every other account (user-fields.ts). The web wizard only
    // checked for non-empty input, so a one-character admin password installed.
    const passwordCheck = checkPassword(adminPassword);
    if (!passwordCheck.ok) {
      return NextResponse.json({ error: `Admin ${passwordCheck.error.charAt(0).toLowerCase()}${passwordCheck.error.slice(1)}` }, { status: 400 });
    }

    if (databasePassword) {
      if (typeof databasePassword !== "string" || /[\0\r\n]/.test(databasePassword)) {
        return NextResponse.json({ error: "Database password cannot contain NUL or line breaks" }, { status: 400 });
      }
      // Validate before making any changes, but rotate only after database setup.
      databasePasswordChange(process.env.DATABASE_URL || "", databasePassword);
    }

    stage = "database schema creation";
    // Step 1: Create database schema with multi-node support
    await logStep("schema", "running", "Creating database tables with multi-node support...");

    await pool.query(`
      -- Roles & Permissions
      CREATE TABLE IF NOT EXISTS roles (
        id SERIAL PRIMARY KEY,
        name VARCHAR(64) NOT NULL UNIQUE,
        display_name VARCHAR(128) NOT NULL,
        color VARCHAR(7) DEFAULT '#3b82f6',
        icon VARCHAR(8) DEFAULT '👤',
        is_system BOOLEAN DEFAULT FALSE,
        is_default BOOLEAN DEFAULT FALSE,
        priority INTEGER DEFAULT 0,
        permissions JSONB NOT NULL DEFAULT '{}',
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Users
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(64) NOT NULL UNIQUE,
        email VARCHAR(255) NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL DEFAULT 'user',
        role_id INTEGER REFERENCES roles(id),
        status VARCHAR(20) NOT NULL DEFAULT 'active',
        avatar_url TEXT,
        bio TEXT,
        location VARCHAR(128),
        website VARCHAR(256),
        theme_config JSONB,
        two_factor_enabled BOOLEAN DEFAULT FALSE,
        two_factor_secret TEXT,
        two_factor_recovery TEXT,
        max_servers INTEGER DEFAULT 5,
        date_of_birth DATE,
        age_verified_at TIMESTAMP,
        last_login_at TIMESTAMP,
        last_login_ip VARCHAR(45),
        login_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Nodes (Multi-Server Support)
      CREATE TABLE IF NOT EXISTS nodes (
        id SERIAL PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        description TEXT,
        hostname VARCHAR(255) NOT NULL,
        ipv4 VARCHAR(45),
        ipv6 VARCHAR(45),
        ssh_port INTEGER DEFAULT 22,
        ssh_user VARCHAR(64),
        ssh_key_path TEXT,
        ssh_password TEXT,
        api_url TEXT,
        api_key TEXT,
        max_servers INTEGER DEFAULT 10,
        max_ram_mb INTEGER DEFAULT 16384,
        max_disk_mb INTEGER DEFAULT 100000,
        game_server_path TEXT DEFAULT '/opt/gameservers',
        steamcmd_path TEXT DEFAULT '/opt/steamcmd',
        status VARCHAR(20) NOT NULL DEFAULT 'offline',
        is_local BOOLEAN DEFAULT FALSE,
        is_default BOOLEAN DEFAULT FALSE,
        maintenance_mode BOOLEAN DEFAULT FALSE,
        last_heartbeat TIMESTAMP,
        location VARCHAR(128),
        provider VARCHAR(64),
        tags JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Node Metrics
      CREATE TABLE IF NOT EXISTS node_metrics (
        id SERIAL PRIMARY KEY,
        node_id INTEGER REFERENCES nodes(id) NOT NULL,
        cpu_percent REAL,
        cpu_load_1 REAL,
        cpu_load_5 REAL,
        cpu_load_15 REAL,
        ram_used_mb REAL,
        ram_total_mb REAL,
        ram_buffer_mb REAL,
        ram_cached_mb REAL,
        disk_used_mb REAL,
        disk_total_mb REAL,
        network_rx_mb REAL,
        network_tx_mb REAL,
        server_count INTEGER,
        ipv6_enabled BOOLEAN,
        recorded_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Game Definitions
      CREATE TABLE IF NOT EXISTS game_definitions (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(64) NOT NULL UNIQUE,
        name VARCHAR(128) NOT NULL,
        engine VARCHAR(64),
        default_port INTEGER NOT NULL,
        steam_app_id VARCHAR(32),
        install_script TEXT NOT NULL,
        start_command TEXT NOT NULL,
        stop_command TEXT,
        config_files JSONB,
        default_config JSONB,
        supports_ipv6 BOOLEAN DEFAULT FALSE,
        icon_emoji VARCHAR(8) DEFAULT '🎮',
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Game Servers
      CREATE TABLE IF NOT EXISTS game_servers (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        node_id INTEGER REFERENCES nodes(id),
        game_id INTEGER REFERENCES game_definitions(id) NOT NULL,
        name VARCHAR(128) NOT NULL,
        ipv4 VARCHAR(45),
        ipv6 VARCHAR(45),
        port INTEGER NOT NULL,
        query_port INTEGER,
        rcon_port INTEGER,
        install_path TEXT NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'stopped',
        pid INTEGER,
        config JSONB,
        variables JSONB,
        auto_restart BOOLEAN DEFAULT TRUE,
        auto_start BOOLEAN DEFAULT FALSE,
        max_ram_mb INTEGER,
        max_cpu_percent INTEGER,
        discord_webhook TEXT,
        discord_notify_start BOOLEAN DEFAULT TRUE,
        discord_notify_stop BOOLEAN DEFAULT TRUE,
        discord_notify_restart BOOLEAN DEFAULT TRUE,
        discord_notify_crash BOOLEAN DEFAULT TRUE,
        discord_notify_players BOOLEAN DEFAULT TRUE,
        discord_channel_id TEXT,
        discord_ip_channel_id TEXT,
        discord_status_enabled BOOLEAN DEFAULT FALSE,
        discord_status_message_id TEXT,
        discord_status_updated_at TIMESTAMP,
        discord_status_error TEXT,
        status_token VARCHAR(64) UNIQUE,
        status_public BOOLEAN DEFAULT FALSE,
        notes TEXT,
        tags JSONB,
        expires_at TIMESTAMP,
        last_started TIMESTAMP,
        last_stopped TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Discord GUID verifications (chat bot: !etverify / !etsync / !desync)
      CREATE TABLE IF NOT EXISTS discord_verifications (
        discord_id VARCHAR(32) PRIMARY KEY,
        guid VARCHAR(32) NOT NULL UNIQUE,
        user_id INTEGER REFERENCES users(id),
        verified_at TIMESTAMP DEFAULT NOW() NOT NULL,
        discord_name TEXT
      );

      -- Third-party sign-in: one row per (provider, provider account)
      CREATE TABLE IF NOT EXISTS oauth_identities (
        id SERIAL PRIMARY KEY,
        provider VARCHAR(16) NOT NULL,
        provider_account_id VARCHAR(64) NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        email VARCHAR(254),
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS oauth_identities_provider_account_uniq
        ON oauth_identities (provider, provider_account_id);
      CREATE INDEX IF NOT EXISTS oauth_identities_user_id_idx
        ON oauth_identities (user_id);

      -- Server Metrics
      CREATE TABLE IF NOT EXISTS server_metrics (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id),
        cpu_percent REAL,
        ram_used_mb REAL,
        ram_total_mb REAL,
        ram_buffer_mb REAL,
        ram_cached_mb REAL,
        disk_used_mb REAL,
        disk_total_mb REAL,
        network_in_kb REAL,
        network_out_kb REAL,
        player_count INTEGER,
        max_players INTEGER,
        recorded_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Forum Categories
      CREATE TABLE IF NOT EXISTS forum_categories (
        id SERIAL PRIMARY KEY,
        name VARCHAR(128) NOT NULL,
        slug VARCHAR(128) NOT NULL UNIQUE,
        description TEXT,
        sort_order INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Forum Threads
      CREATE TABLE IF NOT EXISTS forum_threads (
        id SERIAL PRIMARY KEY,
        category_id INTEGER REFERENCES forum_categories(id) NOT NULL,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        title VARCHAR(256) NOT NULL,
        pinned BOOLEAN DEFAULT FALSE,
        locked BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Forum Posts
      CREATE TABLE IF NOT EXISTS forum_posts (
        id SERIAL PRIMARY KEY,
        thread_id INTEGER REFERENCES forum_threads(id) NOT NULL,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      
        -- League ladder standings
        CREATE TABLE IF NOT EXISTS league_ladder_entries (
          id SERIAL PRIMARY KEY,
          game_id INTEGER REFERENCES game_definitions(id),
          season VARCHAR(64) NOT NULL DEFAULT 'S1',
          team_name VARCHAR(128) NOT NULL,
          tag VARCHAR(12),
          wins INTEGER NOT NULL DEFAULT 0,
          losses INTEGER NOT NULL DEFAULT 0,
          draws INTEGER NOT NULL DEFAULT 0,
          points INTEGER NOT NULL DEFAULT 0,
          streak INTEGER NOT NULL DEFAULT 0,
          logo_emoji VARCHAR(8) DEFAULT '🎯',
          notes TEXT,
          created_by INTEGER REFERENCES users(id),
          updated_by INTEGER REFERENCES users(id),
          created_at TIMESTAMP DEFAULT NOW() NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW() NOT NULL
        );

        CREATE INDEX IF NOT EXISTS league_ladder_entries_game_season_idx
          ON league_ladder_entries (game_id, season);

      -- Install Log
      CREATE TABLE IF NOT EXISTS install_log (
        id SERIAL PRIMARY KEY,
        step VARCHAR(64) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        message TEXT,
        completed_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Settings
      CREATE TABLE IF NOT EXISTS settings (
        id SERIAL PRIMARY KEY,
        key VARCHAR(128) NOT NULL UNIQUE,
        value TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Terms of Service / Privacy Policy acceptances.
      -- Evidence of consent: which published version, from where, when. The
      -- user reference is ON DELETE SET NULL because the record outlives the
      -- account (it also evidences a purchase).
      CREATE TABLE IF NOT EXISTS legal_acceptances (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        surface VARCHAR(16) NOT NULL,
        version VARCHAR(64) NOT NULL,
        documents TEXT NOT NULL,
        email VARCHAR(254),
        reference VARCHAR(64),
        ip_address VARCHAR(45),
        user_agent VARCHAR(256),
        accepted_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS legal_acceptances_user_id_idx ON legal_acceptances (user_id);

      -- Player-count samples (idle + heatmap history)
      CREATE TABLE IF NOT EXISTS player_samples (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id) NOT NULL,
        players INTEGER NOT NULL,
        recorded_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS player_samples_server_idx ON player_samples (server_id, recorded_at);

      -- Tracked login sessions (revocable)
      CREATE TABLE IF NOT EXISTS auth_sessions (
        id SERIAL PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        ip_address VARCHAR(45),
        user_agent VARCHAR(256),
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        last_seen_at TIMESTAMP DEFAULT NOW() NOT NULL,
        revoked_at TIMESTAMP
      );

      -- Server change history (field-level diffs)
      CREATE TABLE IF NOT EXISTS server_changes (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id) NOT NULL,
        user_id INTEGER REFERENCES users(id),
        field VARCHAR(64) NOT NULL,
        from_value TEXT,
        to_value TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS server_changes_server_idx ON server_changes (server_id, created_at);

      -- Idle detection state (zero-player streaks)
      CREATE TABLE IF NOT EXISTS server_idle_state (
        server_id INTEGER PRIMARY KEY REFERENCES game_servers(id) ON DELETE CASCADE,
        zero_players_since TIMESTAMP,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Server stability history (uptime samples)
      CREATE TABLE IF NOT EXISTS server_uptime_history (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id) NOT NULL,
        online BOOLEAN NOT NULL,
        checked_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS server_uptime_history_server_idx
        ON server_uptime_history (server_id, checked_at);

      -- Panel access keys (CD-key gate)
      CREATE TABLE IF NOT EXISTS access_keys (
        id SERIAL PRIMARY KEY,
        key_hash TEXT NOT NULL UNIQUE,
        key_prefix VARCHAR(16) NOT NULL,
        label VARCHAR(128),
        created_by INTEGER REFERENCES users(id),
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        last_used_at TIMESTAMP,
        revoked_at TIMESTAMP
      );

      -- Server presets (one-click setups)
      CREATE TABLE IF NOT EXISTS server_presets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        name VARCHAR(128) NOT NULL,
        description TEXT,
        game_id INTEGER REFERENCES game_definitions(id) NOT NULL,
        variables JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Server lifecycle events (crash/restart history)
      CREATE TABLE IF NOT EXISTS server_events (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id) NOT NULL,
        kind VARCHAR(32) NOT NULL,
        detail TEXT,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Password reset links (raw token only ever exists in the email)
      CREATE TABLE IF NOT EXISTS password_resets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TIMESTAMP NOT NULL,
        used_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Scheduled Tasks
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id SERIAL PRIMARY KEY,
        server_id INTEGER REFERENCES game_servers(id),
        node_id INTEGER REFERENCES nodes(id),
        task_type VARCHAR(32) NOT NULL,
        cron_expression VARCHAR(64),
        command TEXT,
        enabled BOOLEAN DEFAULT TRUE,
        last_run TIMESTAMP,
        next_run TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- Audit Log
      CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id),
        action VARCHAR(64) NOT NULL,
        entity_type VARCHAR(32),
        entity_id INTEGER,
        details JSONB,
        ip_address VARCHAR(45),
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- CMS Pages / Blog / Changelogs
      CREATE TABLE IF NOT EXISTS cms_pages (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(256) NOT NULL UNIQUE,
        title VARCHAR(256) NOT NULL,
        body TEXT NOT NULL,
        type VARCHAR(20) NOT NULL DEFAULT 'blog',
        excerpt TEXT,
        cover_image TEXT,
        published BOOLEAN DEFAULT FALSE,
        pinned BOOLEAN DEFAULT FALSE,
        author_id INTEGER REFERENCES users(id),
        tags JSONB,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW() NOT NULL
      );

      -- API keys. Declared in schema.ts and queried by /api/api-keys, but the
      -- installer never created the table, so key management raised a
      -- "relation does not exist" error on every fresh install.
      CREATE TABLE IF NOT EXISTS api_keys (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        name VARCHAR(128) NOT NULL,
        key_hash TEXT NOT NULL,
        key_prefix VARCHAR(12) NOT NULL,
        permissions JSONB,
        last_used_at TIMESTAMP,
        expires_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api_keys_user_id_idx ON api_keys(user_id);

      -- Forum chat. Same omission: /api/forum/chat queries this table.
      CREATE TABLE IF NOT EXISTS chat_messages (
        id SERIAL PRIMARY KEY,
        user_id INTEGER REFERENCES users(id) NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMP DEFAULT NOW() NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_messages_created_at_idx ON chat_messages(created_at);
      CREATE INDEX IF NOT EXISTS chat_messages_user_id_idx ON chat_messages(user_id);
    `);
    // ── Enforce one server per port, per node ──────────────────────────────
    // Two simultaneous creates could both claim a port: each read the taken
    // list, each saw it free, and each inserted. The second server then failed
    // to bind at launch and reported itself "crashed" with no explanation.
    //
    // A unique index is the only thing that actually closes that window, but
    // it cannot be created while duplicates already exist, so older
    // deployments are repaired first. The oldest server keeps its port; the
    // rest move to the nearest free pair above it, so the new port stays in
    // the range an admin has already forwarded.
    const duplicatePorts = await db.execute(sql`
      SELECT id, node_id, port, name FROM game_servers g
      WHERE EXISTS (
        SELECT 1 FROM game_servers o
        WHERE o.node_id = g.node_id AND o.port = g.port AND o.id < g.id
      )
      ORDER BY node_id, port, id
    `);

    for (const row of duplicatePorts.rows as Array<{
      id: number; node_id: number; port: number; name: string;
    }>) {
      const taken = await db.execute(sql`
        SELECT port FROM game_servers WHERE node_id = ${row.node_id}
        UNION
        SELECT query_port FROM game_servers
        WHERE node_id = ${row.node_id} AND query_port IS NOT NULL
      `);
      const used = new Set(
        (taken.rows as Array<{ port: number }>).map((r) => Number(r.port))
      );
      let candidate = Math.max(Number(row.port) + 1, 1024);
      while (candidate + 1 <= 65535 && (used.has(candidate) || used.has(candidate + 1))) {
        candidate++;
      }
      if (candidate + 1 > 65535) {
        console.warn(`[install] no free port for duplicate server "${row.name}" (id ${row.id})`);
        continue;
      }
      await db.execute(sql`
        UPDATE game_servers
        SET port = ${candidate}, query_port = ${candidate + 1}, updated_at = NOW()
        WHERE id = ${row.id}
      `);
      console.warn(
        `[install] "${row.name}" shared port ${row.port} with another server on the same node; moved to ${candidate}. Update any port forwarding.`
      );
    }

    // CREATE UNIQUE INDEX has no IF NOT EXISTS guarantee against a partial
    // failure, so tolerate an error rather than blocking the whole install.
    try {
      await db.execute(sql`
        CREATE UNIQUE INDEX IF NOT EXISTS game_servers_node_port_uniq
        ON game_servers(node_id, port)
      `);
    } catch (e: unknown) {
      console.warn(
        "[install] could not add the unique port index:",
        e instanceof Error ? e.message : e
      );
    }

    await logStep("schema", "done", "Database tables created with role-based permissions");

    stage = "role creation";
    // Step 2: Seed default roles
    await logStep("roles", "running", "Creating roles...");
    let adminRoleId: number | null = null;
    for (const roleDef of DEFAULT_ROLES) {
      const existing = await db.select().from(roles).where(eq(roles.name, roleDef.name)).limit(1);
      if (existing.length === 0) {
        const [created] = await db.insert(roles).values({
          name: roleDef.name,
          displayName: roleDef.displayName,
          color: roleDef.color,
          icon: roleDef.icon,
          isSystem: roleDef.isSystem,
          isDefault: roleDef.isDefault,
          priority: roleDef.priority,
          permissions: roleDef.permissions,
        }).returning();
        if (roleDef.name === "admin") adminRoleId = created.id;
      } else {
          if (roleDef.isSystem) {
            const mergedPermissions = {
              ...(existing[0].permissions as Record<string, boolean> || {}),
              ...roleDef.permissions,
            };
            await db.update(roles).set({
              displayName: roleDef.displayName,
              color: roleDef.color,
              icon: roleDef.icon,
              priority: roleDef.priority,
              isSystem: roleDef.isSystem,
              isDefault: roleDef.isDefault,
              permissions: mergedPermissions,
              updatedAt: new Date(),
            }).where(eq(roles.id, existing[0].id));
          }
        if (roleDef.name === "admin") adminRoleId = existing[0].id;
      }
    }
    await logStep("roles", "done", `${DEFAULT_ROLES.length} roles created (admin, moderator, user)`);

    stage = "admin account creation";
    // Step 3: Create admin user
    await logStep("admin_user", "running", "Creating admin user...");
    const passwordHash = await hashPassword(adminPassword);

    const existingAdmin = await db.select().from(users).where(eq(users.username, adminUsername)).limit(1);
    if (existingAdmin.length === 0) {
      await db.insert(users).values({
        username: adminUsername,
        email: adminEmail,
        passwordHash,
        role: "admin",
        roleId: adminRoleId,
      });
    }
    await logStep("admin_user", "done", `Admin user '${adminUsername}' created`);

    // Step 4: Note about game templates (NOT auto-seeded)
    await logStep("game_templates", "done", `${gameTemplates.length} game templates available. Install from Games panel.`);

    stage = "forum setup";
    // Step 4: Create forum categories
    await logStep("forum", "running", "Creating forum categories...");
    const forumCats = [
      { name: "Announcements", slug: "announcements", description: "Official announcements and updates", sortOrder: 0 },
      { name: "General Discussion", slug: "general", description: "General gaming discussion", sortOrder: 1 },
      { name: "Server Support", slug: "server-support", description: "Help with game server setup", sortOrder: 2 },
      { name: "Bug Reports", slug: "bugs", description: "Report bugs and issues", sortOrder: 3 },
      { name: "Feature Requests", slug: "features", description: "Suggest new features", sortOrder: 4 },
    ];
    for (const cat of forumCats) {
      const existing = await db.select().from(forumCategories).where(eq(forumCategories.slug, cat.slug)).limit(1);
      if (existing.length === 0) {
        await db.insert(forumCategories).values(cat);
      }
    }
    await logStep("forum", "done", `${forumCats.length} forum categories created`);

    stage = "saving settings";
    // Step 5: Save settings
    await logStep("settings", "running", "Saving panel settings...");
    const settingsData = [
      { key: "panel_name", value: panelName || "GameServer Manager" },
      { key: "install_date", value: new Date().toISOString() },
      ...(((licenseServerUsed && licenseOutcomeOk) || licenseModeUsed === "offline")
        ? [
            { key: "license_server", value: licenseServerUsed },
            { key: "license_activated_at", value: new Date().toISOString() },
            { key: "license_mode", value: licenseModeUsed ?? "online" },
            ...(licenseFingerprintUsed ? [{ key: "license_fingerprint", value: licenseFingerprintUsed }] : []),
            ...(licenseOfflineExpiresAt
              ? [{ key: "license_offline_expires_at", value: new Date(licenseOfflineExpiresAt).toISOString() }]
              : []),
          ]
        : []),
      { key: "version", value: "1.0.0" },
      { key: "multi_node_enabled", value: "true" },
      { key: "ipv6_enabled", value: "true" },
      { key: "buffer_threshold_percent", value: "80" },
      { key: "discord_enabled", value: "true" },
      { key: "available_templates", value: String(gameTemplates.length) },
    ];
    for (const s of settingsData) {
      const existing = await db.select().from(settings).where(eq(settings.key, s.key)).limit(1);
      if (existing.length === 0) {
        await db.insert(settings).values(s);
      } else {
        await db.update(settings).set({ value: s.value, updatedAt: new Date() }).where(eq(settings.key, s.key));
      }
    }
    await logStep("settings", "done", "Panel settings saved");

    if (databasePassword) {
      stage = "database password update";
      await changeInstallDatabasePassword(pool, databasePassword, path.join(process.cwd(), ".env"));
      await logStep("database", "done", "Database password and panel connection settings updated.");
    }

    // ── Master first-run bootstrap ──────────────────────────────────────
    // A fresh key-desk install must stand on its own: a unified master key
    // (shown once), the Ed25519 signing key for offline tokens, and a
    // starter product so the store has something on the shelf immediately.
    // License + access gates are already skipped in master mode.
    let bootstrap: { masterKey: string | null; signingKey: boolean; starterProduct: string | null } | null = null;
    {
      const { isLicenseMasterMode } = await import("@/lib/license-client");
      if (isLicenseMasterMode()) {
        // Failures are not swallowed: a master panel without its key/signing
        // key/store is broken, and the install must stay retryable (installed
        // is written last). Nothing is persisted before the final step below,
        // so a retry can still show a freshly generated key.
        stage = "master panel bootstrap";
        {
          const { ensureShopTables } = await import("@/lib/shop");
          const { ensureLicenseTables } = await import("@/lib/licensing");
          await ensureShopTables();
          await ensureLicenseTables();

          // 1) Unified master key — generated only when nothing exists yet.
          let masterKeyPlaintext: string | null = null;
          let masterKeyHashToStore: { key: string; value: string } | null = null;
          const { masterKeyConfigured, generateMasterKey, hashMasterKey, MASTER_KEY_SETTING } = await import("@/lib/master-key");
          const mkState = await masterKeyConfigured();
          if (!mkState.env && !mkState.stored) {
            masterKeyPlaintext = await generateMasterKey();
            masterKeyHashToStore = { key: MASTER_KEY_SETTING, value: await hashMasterKey(masterKeyPlaintext) };
          }

          // 2) Signing key for offline tokens (private PEM stays in settings).
          let signingKeyCreated = false;
          const SIGNING_SETTING = "license_signing_private_key";
          const [signingRow] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, SIGNING_SETTING)).limit(1);
          if (!signingRow?.value) {
            const { generateKeyPairSync } = await import("node:crypto");
            const pair = generateKeyPairSync("ed25519");
            const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
            await db.insert(settings).values({ key: SIGNING_SETTING, value: privatePem });
            signingKeyCreated = true;
          }

          // 3) Starter product so the store opens with something to sell.
          const { shopProducts } = await import("@/db/schema");
          const [countRow] = await db.select({ n: sql<number>`count(*)::int` }).from(shopProducts);
          let starterProduct: string | null = null;
          if ((countRow?.n ?? 0) === 0) {
            await db.insert(shopProducts).values({
              name: "Solo License",
              description: "A license key for GameServer Manager — 1 activation, never expires.",
              priceCents: 900,
              currency: "usd",
              maxActivations: 1,
              durationDays: null,
              kind: "onetime",
            });
            starterProduct = "Solo License";
          }

          // Persist the key hash last, so every earlier failure leaves nothing
          // behind that would hide the one-time plaintext from a retry.
          if (masterKeyHashToStore) {
            await db.insert(settings).values(masterKeyHashToStore);
          }

          bootstrap = { masterKey: masterKeyPlaintext, signingKey: signingKeyCreated, starterProduct };
          await logStep("master-bootstrap", "done", "Master panel bootstrapped: master key, signing key and starter product ready.");
        }
      }
    }

    // A failed first install must remain retryable, including password updates.
    stage = "finalizing installation";
    await db.insert(settings).values({ key: "installed", value: "true" })
      .onConflictDoUpdate({ target: settings.key, set: { value: "true", updatedAt: new Date() } });

    return NextResponse.json({ 
      ok: true, 
      message: "Installation complete!",
      stats: {
        templatesAvailable: gameTemplates.length,
        forumCategories: forumCats.length,
        multiNodeEnabled: true,
      },
      bootstrap,
    });
  } catch (e: unknown) {
    return apiError(e, installErrorMessage(e, stage), 500);
  }
}

async function logStep(step: string, status: string, message: string) {
  try {
    const existing = await db.select().from(installLog).where(eq(installLog.step, step)).limit(1);
    if (existing.length === 0) {
      await db.insert(installLog).values({
        step,
        status,
        message,
        completedAt: status === "done" ? new Date() : null,
      });
    } else {
      await db
        .update(installLog)
        .set({ status, message, completedAt: status === "done" ? new Date() : null })
        .where(eq(installLog.step, step));
    }
  } catch {
    // Log table may not exist during early steps
  }
}
