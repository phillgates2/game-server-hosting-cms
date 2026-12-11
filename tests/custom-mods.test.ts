import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { JSDOM } from "jsdom";
import { validateModVariable } from "../src/lib/custom-mods";
import { wolfensteinET } from "../src/db/games/wolfenstein-et";
import { SOURCE_GAME_DIRS, sourceModVariables } from "../src/db/games/source-mods";
import { buildTemplateUpdateScript } from "../src/lib/server-update-script";

test("mod names are safe identifiers on creation and when rendering existing servers", () => {
  for (const slug of ["wolfenstein-et", ...Object.keys(SOURCE_GAME_DIRS)]) {
    const key = slug === "wolfenstein-et" ? "ET_MOD" : "MOD_PLATFORM";
    for (const value of ["legacy", "my_mod-2", "a"]) assert.equal(validateModVariable(slug, { [key]: value }), null);
    for (const value of ["", "../outside", ".", "$(touch /tmp/x)", 'a";id', "a b", "-bad", "a".repeat(65), 1]) assert.ok(validateModVariable(slug, { [key]: value }), `${slug}: ${value}`);
    assert.equal(validateModVariable(slug, {}), null);
  }
  assert.equal(validateModVariable("other-game", { ET_MOD: "not a mod name" }), null);
});

test("ET custom folder remains selected in installer, configuration and launch", () => {
  const def = wolfensteinET.variables.find(v => v.env_variable === "ET_MOD")!;
  // Each ET instance uses its server row's port for both IP families and the
  // launcher execs the game in-place, keeping the panel PID equal to etlded.
  assert.ok(wolfensteinET.startCommand.includes("&& exec ./etlded"));
  assert.ok(wolfensteinET.startCommand.includes("+set net_port {{PORT}}"));
  assert.equal(wolfensteinET.defaultConfig.net_port6, "{{PORT}}");
  assert.equal(wolfensteinET.variables.some(v => v.env_variable === "NET_PORT6"), false);
  assert.equal(def.custom_input, true);
  assert.equal(def.enum_values?.legacy?.includes("default"), true);
  assert.equal(wolfensteinET.configFiles["{{ET_MOD}}/server.cfg"], "server.cfg");
  assert.match(wolfensteinET.startCommand.replace("{{ET_MOD}}", "custom_mod"), /\+set fs_game custom_mod/);
  const script = wolfensteinET.installScript;
  const start = script.indexOf('case "$ET_MOD" in', script.indexOf("install_nitmod()"));
  const end = script.indexOf("# Rotation directive", start);
  assert.ok(start >= 0 && end > start);
  const piece = script.slice(start, end).replace('mkdir -p "$MOD_DIR"', 'printf "RESULT=%s\\n" "$MOD_DIR"');
  const result = spawnSync("bash", ["-c", `ET_MOD=custom_mod\n${piece}`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /RESULT=custom_mod/);
  assert.match(result.stdout, /install its 32-bit server files manually/);
  assert.match(script, /USE_ARCH="i386"/);
});

test("updates retain custom ET mod and reject unsafe stored values", () => {
  const server = { name: "test", installPath: "/tmp/server", port: 27960, queryPort: null, rconPort: null, config: {}, gameSlug: "wolfenstein-et", installScript: null, steamcmdPath: null };
  const script = buildTemplateUpdateScript({ ...server, variables: { ET_MOD: "my_mod" } });
  assert.match(script!, /ET_MOD="my_mod"/);
  assert.throws(() => buildTemplateUpdateScript({ ...server, variables: { ET_MOD: '";evil' } }), /ET_MOD must/);
  assert.equal(sourceModVariables()[0].custom_input, true);
});

test("custom select opens a text field, preserves typing, and can return to a predefined choice", async () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  set("window", dom.window); set("document", dom.window.document); set("navigator", dom.window.navigator);
  set("HTMLElement", dom.window.HTMLElement); set("Event", dom.window.Event); set("IS_REACT_ACT_ENVIRONMENT", true);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { VarField } = await import("../src/components/panels/ServersPanel");
  const def = wolfensteinET.variables.find(v => v.env_variable === "ET_MOD")!;
  let selected = "legacy";
  function Harness() {
    const [value, setValue] = React.useState(selected);
    return React.createElement(VarField, { v: def, value, inputCls: "", onChange: (_key: string, next: string) => { selected = next; setValue(next); } });
  }
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  await React.act(async () => root.render(React.createElement(Harness)));
  const select = host.querySelector("select")!;
  assert.equal(host.querySelector("input"), null);
  await React.act(async () => { select.value = "__custom_mod__"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  const input = host.querySelector("input")!;
  assert.ok(input); assert.equal(selected, "");
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await React.act(async () => { setter.call(input, "my_mod"); input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  assert.equal(selected, "my_mod");
  assert.equal(host.querySelector("input"), input);
  await React.act(async () => { select.value = "jaymod"; select.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  assert.equal(selected, "jaymod"); assert.equal(host.querySelector("input"), null);
  await React.act(async () => root.unmount());
  dom.window.close();
});
