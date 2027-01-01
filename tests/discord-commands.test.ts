/**
 * Tests for the chat bot's command output.
 *
 * The embed builders are pure, so every command's message can be asserted
 * without a gateway connection. Also covers the WolfET channel-name update.
 *
 *   npm test
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  whoEmbeds,
  allServersEmbeds,
  statsEmbeds,
  top10Embeds,
  desyncEmbeds,
} from "../src/lib/discord-commands";
import {
  statusChannelName,
  statusChannelLabel,
  truncateChannelName,
  sanitizeChannelName,
  isValidWebhookUrl,
  serverConnectAddress,
  ipChannelName,
  ipChannelTopic,
} from "../src/lib/discord";

const XP = (v: number[]) =>
  Buffer.from(v.map((n, i) => `S${i}\\${n}`).join("\\"), "utf8").toString("base64");

describe("whoEmbeds", () => {
  test("carries the live board view, pings, and a last-updated footer", () => {
    const { embeds } = whoEmbeds({
      serverName: "Main OZ",
      gameName: "Wolfenstein: Enemy Territory",
      address: "`51.161.131.149:27960`",
      online: true,
      map: "et_beach",
      players: 2,
      maxPlayers: 24,
      names: ["^5Rifleman^7", "Medic"],
      pings: [12, 8],
      hostname: "OZ Team Server",
    }, new Date(2026, 8, 26, 12, 34, 56));
    const e = embeds[0];
    assert.match(e.title, /🎮 OZ Team Server — Server Status/);
    assert.equal(e.fields[0].name, "Status");
    assert.equal(e.fields[0].value, "🟢 Online");
    assert.ok(e.fields.some((f) => f.name === "Map" && f.value === "et_beach"));
    assert.ok(e.fields.some((f) => f.name === "Players Online" && f.value === "2"));
    const roster = e.fields.find((f) => f.name === "Current Players");
    assert.ok(roster);
    assert.equal(roster.value.split("\n")[0], "• Rifleman [12ms]", "colour codes stripped, ping shown");
    assert.equal(roster.value.split("\n")[1], "• Medic [8ms]");
    assert.equal(e.footer?.text, "Last updated: 12:34:56");
  });

  test("shows the empty roster honestly when nobody is online", () => {
    const { embeds } = whoEmbeds({
      serverName: "Main OZ", gameName: "ET", address: "`a:1`",
      online: false, names: [], pings: [],
    });
    const roster = embeds[0].fields.find((f) => f.name === "Current Players");
    assert.equal(roster?.value, "No players currently online");
    assert.equal(embeds[0].fields[0].value, "🔴 Offline");
  });
});

describe("allServersEmbeds", () => {
  test("summarises real players across servers with hostnames and pings", () => {
    const { embeds } = allServersEmbeds([
      { serverName: "Main OZ", gameName: "ET", address: "`a:1`", online: true, players: 5, maxPlayers: 24, names: ["^5A^7", "B", "C", "D", "E"], pings: [10, 12, 14, 16, 18], hostname: "OZ Main", map: "et_beach" },
      { serverName: "OZ #2", gameName: "ET", address: "`b:2`", online: true, players: 0, map: "et_morocco" },
      { serverName: "OZ #3", gameName: "ET", address: "`c:3`", online: false },
    ], "ET Servers");
    const e = embeds[0];
    assert.match(String(e.description), /Total Real Players: \*\*5\*\*/);
    assert.ok(e.fields.some((f) => f.name === "👍 Servers online" && f.value === "2/3"));
    assert.ok(e.fields.some((f) => f.name === "👥 Total real players" && f.value === "5"));
    const main = e.fields.find((f) => f.name.includes("OZ Main"));
    assert.ok(main, "hostname drives the field name");
    assert.match(main.value, /A \[10ms\]/);
    assert.match(main.value, /Map: et_beach/);
  });

  test("empty state is explicit with the active-servers footer", () => {
    const { embeds } = allServersEmbeds([{ serverName: "S", gameName: "ET", address: "`x:1`", online: false }], "ET Servers");
    assert.ok(embeds[0].fields.some((f) => f.name === "No Players Online"));
    assert.equal(embeds[0].footer?.text, "Active Servers: 0/1");
  });

  test("external servers are labeled and counted in the same embed", () => {
    const { embeds } = allServersEmbeds([
      { serverName: "Main OZ", gameName: "ET", address: "`a:1`", online: true, players: 2, names: ["A", "B"], pings: [10, 12], hostname: "OZ Main", map: "et_beach" },
      { serverName: "203.44.23.44:27960", gameName: "ET", address: "`203.44.23.44:27960`", online: true, players: 3, names: ["C", "D", "E"], pings: [4, 6, 8], hostname: "Pubsie", map: "et_morocco", external: true },
      { serverName: "198.51.100.7:27960", gameName: "ET", address: "`198.51.100.7:27960`", online: false, external: true },
    ], "ET Servers");
    const e = embeds[0];
    assert.ok(String(e.description).includes("Total Real Players: **5**"), "extras count toward the total");
    assert.ok(e.fields.some((f) => f.name === "👍 Servers online" && f.value === "2/3"));
    assert.ok(e.fields.some((f) => f.name === "👥 Total real players" && f.value === "5"));
    const ext = e.fields.find((f) => f.name === "🌐 Pubsie — 3 players");
    assert.ok(ext, "external server is labeled with a globe in the field name");
    assert.ok(ext.value.startsWith("**🌐 Pubsie**"), "the field value carries the globe label too");
    assert.ok(ext.value.includes("IP: `203.44.23.44:27960`"));
    const panel = e.fields.find((f) => f.name === "OZ Main — 2 players");
    assert.ok(panel, "panel server field is present");
    assert.ok(!panel.name.startsWith("🌐"), "panel servers keep their plain label");
  });
});

describe("statsEmbeds", () => {
  test("shows level, last-active, all seven skills and total XP", () => {
    const { embeds } = statsEmbeds({
      name: "^5Rifleman^7",
      level: 12,
      xp: XP([10, 20, 30, 40, 50, 60, 70]),
      guid: "AB7F5B25B19CFE79EFFCE6FF788DCECD",
      timestamp: 1700000000,
    });
    const e = embeds[0];
    assert.match(e.title, /Rifleman/);
    const general = e.fields.find((f) => f.name === "General Info");
    assert.ok(general && general.value.includes("Level: 12"));
    assert.ok(general && general.value.includes("<t:1700000000:R>"));
    const skills = e.fields.find((f) => f.name === "Skills");
    assert.ok(skills && skills.value.includes("Battle Sense: 10"));
    assert.ok(skills && skills.value.includes("Covert Ops: 70"));
    assert.equal(e.fields.find((f) => f.name === "Total XP")?.value, "280");
  });
});

describe("top10Embeds", () => {
  test("medals, padding and ordering", () => {
    const { embeds } = top10Embeds([
      { name: "Rifleman", xp: 12000 },
      { name: "Medic", xp: 8000 },
      { name: "Sniper", xp: 5000 },
    ]);
    const leaderboard = embeds[0].fields[0].value;
    assert.ok(leaderboard.includes("🥇"));
    assert.ok(leaderboard.includes("🥈"));
    assert.ok(leaderboard.includes("🥉"));
    assert.ok(leaderboard.includes("12,000 XP"));
    assert.equal(embeds[0].color, 0xffd700);
  });

  test("empty leaderboard is handled", () => {
    const { embeds } = top10Embeds([]);
    assert.equal(embeds[0].fields[0].value, "No players found");
  });
});

describe("desyncEmbeds", () => {
  test("shows the disconnected details", () => {
    const { embeds } = desyncEmbeds("AB7F5B25B19CFE79EFFCE6FF788DCECD", "Rifleman#1234");
    const e = embeds[0];
    assert.match(e.fields[0].value, /Rifleman/);
    assert.match(e.fields[0].value, /AB7F5B25B19CFE79EFFCE6FF788DCECD/);
  });
});

describe("statusChannelName (channel rename)", () => {
  test("green whenever the server is up, red when down — never amber", () => {
    assert.equal(statusChannelName({ online: true, players: 5, map: "et_beach" }), "🟢 ET: (5) - et_beach");
    assert.equal(statusChannelName({ online: true, players: 0, map: "et_beach" }), "🟢 ET: (0) - et_beach", "0 players is still up → green");
    assert.equal(statusChannelName({ online: true, players: 0 }), "🟢 ET: (0) - unknown-map");
    assert.equal(statusChannelName({ online: false }), "🔴 ET: Server Offline");
    assert.equal(statusChannelName({ online: true, players: 3, map: "goldrush" }, "oz"), "🟢 oz: (3) - goldrush");
    assert.ok(!statusChannelName({ online: true, players: 0 }).includes("🟠"), "the amber state is gone");
  });

  test("an unknown player count shows (?) instead of a misleading (0)", () => {
    assert.equal(statusChannelName({ online: true, map: "et_beach" }), "🟢 ET: (?) - et_beach");
  });

  test("the channel name never exceeds Discord's 100 characters", () => {
    const name = `🟢 ET: (${"9".repeat(32)}) - ${"x".repeat(200)}`;
    const label = truncateChannelName(name);
    assert.ok([...label].length <= 100);
  });

  test("truncation counts code points, so an emoji is never cut in half", () => {
    // 100 plain characters plus an emoji is 101 code points (102 UTF-16 units):
    // a plain slice(0, 100) would keep the high surrogate alone, and Discord
    // rejects a name containing half an emoji outright.
    const name = `${"x".repeat(100)}🟢`;
    const safe = truncateChannelName(name);
    assert.equal([...safe].length, 100, "the emoji is dropped whole, not split");
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(safe), "no lone surrogate");
  });
});

describe("statusChannelName carries the server name", () => {
  test("the server's name is part of the heading", () => {
    assert.equal(
      statusChannelName({ serverName: "My Server", online: true, players: 5, map: "et_beach" }),
      "🟢 My Server: (5) - et_beach"
    );
    assert.equal(
      statusChannelName({ serverName: "My Server", online: false }),
      "🔴 My Server: Server Offline"
    );
  });

  test("the game label is only a fallback when no server name is usable", () => {
    assert.equal(statusChannelName({ serverName: "   ", online: true, players: 2, map: "x" }, "oz"), "🟢 oz: (2) - x");
    assert.equal(statusChannelName({ online: true, players: 2, map: "x" }, "oz"), "🟢 oz: (2) - x");
  });

  test("a mention-like server name is sanitised", () => {
    assert.equal(sanitizeChannelName("@everyone please"), "everyone please");
    assert.equal(sanitizeChannelName("a\nb\tc"), "a b c");
    assert.equal(sanitizeChannelName("  spaced   out  "), "spaced out");
    assert.equal(statusChannelName({ serverName: "@everyone", online: true, players: 1, map: "m" }), "🟢 everyone: (1) - m");
  });

  test("a very long server name never pushes the status out of the 100-char cap", () => {
    const name = statusChannelName({
      serverName: "x".repeat(200),
      online: true,
      players: 12,
      map: "et_beach",
    });
    assert.ok([...name].length <= 100, `got ${[...name].length} code points`);
    assert.ok(name.startsWith("🟢 "), "the status dot is always first");
    assert.ok(name.includes("(12)"), "the player count survives");
    assert.ok(name.includes("et_beach"), "the map survives");
  });

  test("a long map name is capped before the server name is shortened", () => {
    const name = statusChannelName({
      serverName: "my-server",
      online: true,
      players: 3,
      map: "m".repeat(120),
    });
    assert.ok([...name].length <= 100);
    assert.ok(name.includes("my-server"), "the server name is kept while the map is capped");
  });
});

describe("IP channel naming", () => {
  test("prefers the public IPv4 address", () => {
    assert.equal(serverConnectAddress({ ipv4: "203.0.113.7", ipv6: null, port: 27015 }), "203.0.113.7:27015");
    assert.equal(ipChannelName({ ipv4: "203.0.113.7", port: 27015 }), "203.0.113.7:27015");
  });

  test("ignores the 0.0.0.0 bind default and falls back to IPv6 or the node host", () => {
    assert.equal(serverConnectAddress({ ipv4: "0.0.0.0", ipv6: "2001:db8::1", port: 25565 }), "[2001:db8::1]:25565");
    assert.equal(serverConnectAddress({ ipv4: "0.0.0.0", ipv6: null, host: "node.example.com", port: 27015 }), "node.example.com:27015");
    assert.equal(serverConnectAddress({ ipv4: null, ipv6: null, host: null, port: 27015 }), null);
  });

  test("a server with no address has no IP channel name", () => {
    assert.equal(ipChannelName({ ipv4: "0.0.0.0", port: 25565 }), null);
  });

  test("the topic carries the server name, game, address and query port", () => {
    const topic = ipChannelTopic({
      name: "My Server",
      gameName: "Minecraft",
      ipv4: "203.0.113.7",
      port: 25565,
      queryPort: 25566,
    });
    assert.match(topic, /My Server/);
    assert.match(topic, /Minecraft/);
    assert.match(topic, /203\.0\.113\.7:25565/);
    assert.match(topic, /Query port: 25566/);
  });
});

describe("statusChannelLabel", () => {
  test("the ET slug gets the community bot's label, any game gets its own", () => {
    assert.equal(statusChannelLabel("wolfenstein-et", "Wolfenstein: Enemy Territory"), "ET");
    assert.equal(statusChannelLabel("cs2", "Counter-Strike 2"), "counter");
    assert.equal(statusChannelLabel("minecraft", "Minecraft (Java)"), "minecraft");
  });

  test("a missing or unusable game name still yields a name Discord accepts", () => {
    assert.equal(statusChannelLabel(null, null), "server");
    assert.equal(statusChannelLabel("custom", "!!! ???"), "server");
  });

  test("a heading built from a long game name still truncates cleanly", () => {
    const label = statusChannelLabel("custom", "A".repeat(80));
    const name = statusChannelName({ online: true, players: 5, map: "et_beach" }, label);
    assert.ok(truncateChannelName(name).length > 0);
  });
});

describe("webhook URL validation (unchanged contract)", () => {
  test("still rejects non-Discord hosts", () => {
    assert.equal(isValidWebhookUrl("https://evil.com/api/webhooks/1/a"), false);
  });
});
