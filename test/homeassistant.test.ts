import { describe, expect, it } from "vitest";
import { createHomeAssistantDriver, HaClient } from "../src/index.js";
import type { HaEntityMeta, HaState } from "../src/client.js";
import type { ToolProviderRuntime } from "@karakuri/plugin-sdk";

const SAMPLE_STATES: HaState[] = [
  {
    entity_id: "light.living_main",
    state: "on",
    attributes: { friendly_name: "メイン照明", brightness: 200 },
    last_changed: "2026-12-17T06:00:00Z",
    last_updated: "2026-12-17T06:05:00Z",
  },
  {
    entity_id: "lock.front_door",
    state: "locked",
    attributes: { friendly_name: "玄関ドア" },
    last_changed: "2026-12-17T01:00:00Z",
    last_updated: "2026-12-17T01:00:00Z",
  },
  {
    entity_id: "sensor.living_temp",
    state: "22.5",
    attributes: { friendly_name: "温度計", unit_of_measurement: "°C" },
  },
  {
    entity_id: "switch.old_plug",
    state: "off",
    attributes: { friendly_name: "古いプラグ" },
  },
];

const SAMPLE_SERVICES = [
  { domain: "light", services: { turn_on: { name: "Turn on", description: "照明をつける", fields: { brightness: {} } }, turn_off: { name: "Turn off" } } },
  { domain: "lock", services: { lock: { name: "Lock" }, unlock: { name: "Unlock" } } },
  { domain: "shell_command", services: { run: { name: "Run" } } },
  { domain: "hassio", services: { host_reboot: { name: "Reboot" } } },
];

const SAMPLE_REGISTRIES = new Map<string, HaEntityMeta>([
  ["light.living_main", { areaId: "living", areaName: "リビング", deviceId: "dev_light", deviceName: "天井ライト" }],
  ["sensor.living_temp", { areaId: "living", areaName: "リビング" }],
  ["lock.front_door", { areaId: "entrance", areaName: "玄関", deviceId: "dev_lock", deviceName: "スマートロック" }],
]);

function createMockDriver(opts: { status?: number; registries?: Map<string, HaEntityMeta> } = {}) {
  const calls: { method: string; url: string; auth?: string; body?: unknown }[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, auth: headers.Authorization, body });

    if (opts.status) {
      return new Response("error", { status: opts.status });
    }
    if (url.endsWith("/api/")) {
      return new Response(JSON.stringify({ message: "API running." }), { status: 200 });
    }
    if (url.endsWith("/api/config")) {
      return new Response(JSON.stringify({ time_zone: "Asia/Tokyo" }), { status: 200 });
    }
    if (url.endsWith("/api/states")) {
      return new Response(JSON.stringify(SAMPLE_STATES), { status: 200 });
    }
    if (url.includes("/api/states/")) {
      const id = decodeURIComponent(url.split("/api/states/")[1]!);
      const found = SAMPLE_STATES.find((s) => s.entity_id === id);
      if (!found) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(found), { status: 200 });
    }
    if (url.endsWith("/api/services")) {
      return new Response(JSON.stringify(SAMPLE_SERVICES), { status: 200 });
    }
    if (url.includes("/api/services/")) {
      return new Response(JSON.stringify([{ entity_id: body?.entity_id ?? "light.living_main", state: "off" }]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const driver = createHomeAssistantDriver(
    { invalid: (m) => new Error(`INVALID:${m}`), externalText: (b) => b },
    {
      createClient: (o) =>
        new HaClient({
          ...o,
          fetchFn: mockFetch,
          fetchRegistriesFn: async () => opts.registries ?? SAMPLE_REGISTRIES,
        }),
    },
  );
  return { driver, calls };
}

function makeRuntime(config: Record<string, unknown>, token = "ha-secret-token"): ToolProviderRuntime {
  return {
    id: "homeassistant",
    name: "Home Assistant",
    config,
    secret: async (name) => (name === "token" ? token : undefined),
    setInternalSecret: async () => true,
  };
}

const dummyCtx = { runId: "r1", sessionId: "s1", callId: "c1", agentId: "iekanri", settings: {}, agentSecret: async () => undefined };

describe("karakuri-home-assistant-plugin", () => {
  it("validates config URL and verifies connection in discover()", async () => {
    const { driver, calls } = createMockDriver();
    expect(() => driver.parseConfig({ url: "ftp://ha.local" })).toThrow("INVALID:");
    expect(() => driver.parseConfig({ url: "" })).toThrow("INVALID:");

    const parsed = driver.parseConfig({ url: "http://ha.local:8123/" });
    expect(parsed).toEqual({ url: "http://ha.local:8123", blockLocks: true, allowIndirectTargets: false });

    const tools = await driver.discover(makeRuntime(parsed), new AbortController().signal);
    expect(tools.map((t) => t.name)).toEqual(["ha_list_entities", "ha_get_state", "ha_list_services", "ha_call_service"]);
    expect(calls[0]?.auth).toBe("Bearer ha-secret-token");
  });

  it("reports 401 auth failure clearly on discover()", async () => {
    const { driver } = createMockDriver({ status: 401 });
    const cfg = driver.parseConfig({ url: "http://ha.local:8123" });
    await expect(driver.discover(makeRuntime(cfg, "bad-token"), new AbortController().signal)).rejects.toThrow("401");
  });

  it("lists entities with domain, area (via registry), name, entity_ids, and max filters", async () => {
    const { driver } = createMockDriver();
    const cfg = driver.parseConfig({ url: "http://ha.local:8123", entityDenylist: "switch.old_*" });
    const rt = makeRuntime(cfg);

    // area フィルタで friendly_name に部屋名がなくてもリビングの 2 件を引ける
    const byArea = await driver.execute(rt, "ha_list_entities", { area: "リビング" }, dummyCtx);
    expect(byArea.isError).toBeUndefined();
    const areaJson = JSON.parse((byArea.content[0] as { text: string }).text);
    expect(areaJson.entities.map((e: any) => e.entity_id)).toEqual(["light.living_main", "sensor.living_temp"]);
    expect(areaJson.entities[0].area).toBe("リビング");

    // denylist 対象の switch.old_plug は一覧に出ない
    const all = await driver.execute(rt, "ha_list_entities", {}, dummyCtx);
    const allJson = JSON.parse((all.content[0] as { text: string }).text);
    expect(allJson.entities.map((e: any) => e.entity_id)).not.toContain("switch.old_plug");
    // 鍵の状態確認は一覧に出る
    expect(allJson.entities.map((e: any) => e.entity_id)).toContain("lock.front_door");

    // max による切り詰め
    const capped = await driver.execute(rt, "ha_list_entities", { max: 1 }, dummyCtx);
    const capJson = JSON.parse((capped.content[0] as { text: string }).text);
    expect(capJson.count).toBe(1);
    expect(capJson.truncated).toBe(true);
  });

  it("gets single entity state (including locks) with local timestamps and enforces denylist", async () => {
    const { driver } = createMockDriver();
    const cfg = driver.parseConfig({ url: "http://ha.local:8123", blockLocks: true, entityDenylist: "switch.old_*" });
    const rt = makeRuntime(cfg);

    // 鍵の読み取りは blockLocks: true でも許可される
    const lockState = await driver.execute(rt, "ha_get_state", { entity_id: "lock.front_door" }, dummyCtx);
    expect(lockState.isError).toBeUndefined();
    const lockJson = JSON.parse((lockState.content[0] as { text: string }).text);
    expect(lockJson.state).toBe("locked");
    expect(lockJson.time_zone).toBe("Asia/Tokyo");
    expect(lockJson.last_changed_local).toContain("2026-12-17T10:00:00");

    // denylist 対象は拒否される
    const denied = await driver.execute(rt, "ha_get_state", { entity_id: "switch.old_plug" }, dummyCtx);
    expect(denied.isError).toBe(true);
  });

  it("lists services excluding blocked dangerous domains and annotating locked domains", async () => {
    const { driver } = createMockDriver();
    const cfg = driver.parseConfig({ url: "http://ha.local:8123", blockLocks: true });
    const rt = makeRuntime(cfg);

    const res = await driver.execute(rt, "ha_list_services", {}, dummyCtx);
    const json = JSON.parse((res.content[0] as { text: string }).text);
    const domains = json.domains.map((d: any) => d.domain);
    expect(domains).toContain("light");
    expect(domains).toContain("lock");
    expect(domains).not.toContain("shell_command");
    expect(domains).not.toContain("hassio");
    expect(json.domains.find((d: any) => d.domain === "lock").blocked).toBe(true);
  });

  it("blocks lock control via domain, entity_id, nested data, all, indirect targets, and dangerous domains", async () => {
    const { driver, calls } = createMockDriver();
    const cfg = driver.parseConfig({ url: "http://ha.local:8123", blockLocks: true, allowIndirectTargets: false });
    const rt = makeRuntime(cfg);

    const blockedCases = [
      { domain: "lock", service: "unlock", entity_id: "lock.front_door" },
      { domain: "homeassistant", service: "turn_off", entity_id: "lock.front_door" },
      { domain: "homeassistant", service: "turn_off", data: { entity_id: ["light.living_main", "lock.front_door"] } },
      { domain: "light", service: "turn_off", data: { nested: { target_entity_id: "lock.front_door" } } },
      { domain: "light", service: "turn_off", entity_id: "all" },
      { domain: "light", service: "turn_off", data: { area_id: "living" } },
      { domain: "shell_command", service: "run" },
      { domain: "../api/config", service: "get" },
    ];

    for (const args of blockedCases) {
      expect(driver.assess?.("ha_call_service", args, {})?.atLeast).toBe("deny");
      const res = await driver.execute(rt, "ha_call_service", args, dummyCtx);
      expect(res.isError).toBe(true);
    }
    // 1 回も Home Assistant API を叩いていないこと
    expect(calls).toHaveLength(0);

    // 通常の照明操作は許可される
    expect(driver.assess?.("ha_call_service", { domain: "light", service: "turn_off", entity_id: "light.living_main" }, {})).toBeUndefined();
    const ok = await driver.execute(rt, "ha_call_service", { domain: "light", service: "turn_off", entity_id: "light.living_main" }, dummyCtx);
    expect(ok.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://ha.local:8123/api/services/light/turn_off");
  });

  it("checks area registry for locks when allowIndirectTargets is true and blockLocks is true", async () => {
    const { driver, calls } = createMockDriver();
    const cfg = driver.parseConfig({ url: "http://ha.local:8123", blockLocks: true, allowIndirectTargets: true });
    const rt = makeRuntime(cfg);

    // 玄関エリアには lock.front_door があるので拒否
    const blocked = await driver.execute(rt, "ha_call_service", { domain: "light", service: "turn_off", data: { area_id: "entrance" } }, dummyCtx);
    expect(blocked.isError).toBe(true);
    expect(calls).toHaveLength(0);

    // リビングエリアには鍵がないので許可
    const ok = await driver.execute(rt, "ha_call_service", { domain: "light", service: "turn_off", data: { area_id: "living" } }, dummyCtx);
    expect(ok.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
