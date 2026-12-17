import type { PluginHelpers, ToolDefinition, ToolResult } from "@karakuri/plugin-sdk";
import type { HaClient, HaEntityMeta, HaState } from "./client.js";
import { BLOCKED_DOMAINS, ENTITY_ID_RE, entityFilterViolation, type HaConfig, validateServiceCall } from "./safety.js";

export const HA_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "ha_list_entities",
    label: "Home Assistant 機器一覧",
    description:
      "Home Assistant の機器（エンティティ）一覧を取得します。件数が多い環境では domain・area・name・entity_ids で絞り込んでください。部屋に関する依頼は name ではなく area で絞り込みます。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "絞り込むドメイン（例: light, switch, climate, sensor, binary_sensor, cover, fan, lock, media_player）",
        },
        area: {
          type: "string",
          description: "絞り込むエリア／部屋名（例: リビング, living room, kitchen）。エリアレジストリで解決します。",
        },
        name: {
          type: "string",
          description: "friendly_name または entity_id に対する部分一致フィルタ",
        },
        entity_ids: {
          type: "array",
          items: { type: "string" },
          description: "取得したい entity_id の一覧（指定すると domain / area / name は無視されます）",
        },
        max: {
          type: "integer",
          minimum: 1,
          description: "返す最大件数",
        },
      },
      required: [],
    },
  },
  {
    name: "ha_get_state",
    label: "Home Assistant 状態取得",
    description:
      "指定した 1 つのエンティティの詳しい状態と属性（明るさ・設定温度・センサー値など）を取得します。ローカル時刻の項目（last_changed_local 等）も含まれます。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        entity_id: {
          type: "string",
          description: "取得する entity_id（例: light.living_room, lock.front_door, sensor.temperature）",
        },
      },
      required: ["entity_id"],
    },
  },
  {
    name: "ha_list_services",
    label: "Home Assistant サービス一覧",
    description: "Home Assistant で呼び出せるサービス（操作）とパラメーターの一覧を取得します。",
    defaultAction: "allow",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "絞り込むドメイン（例: light, climate, switch）。省略するとすべて返します。",
        },
      },
      required: [],
    },
  },
  {
    name: "ha_call_service",
    label: "Home Assistant 操作",
    description:
      "Home Assistant のサービスを呼び出して機器を操作します。entity_id は推測せず ha_list_entities で確認した値を使い、domain は対象エンティティのドメインに合わせてください。",
    defaultAction: "auto",
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          description: "サービスのドメイン（例: light, switch, climate, cover, fan, media_player, scene, script）",
        },
        service: {
          type: "string",
          description: "サービス名（例: turn_on, turn_off, toggle, set_temperature, set_hvac_mode）",
        },
        entity_id: {
          type: "string",
          description: "操作対象の entity_id（例: light.living_room）",
        },
        data: {
          type: "object",
          description: "追加のサービスパラメーター（例: {\"brightness\": 200}、{\"temperature\": 23}）",
        },
      },
      required: ["domain", "service"],
    },
  },
];

function okJson(data: unknown, helpers?: Pick<PluginHelpers, "externalText">): ToolResult {
  const json = JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text: helpers ? helpers.externalText(json) : json }] };
}

function errText(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function formatLocalTimestamp(iso: unknown, timeZone: string): string | undefined {
  if (typeof iso !== "string" || !iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat("sv-SE", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZoneName: "shortOffset",
    })
      .format(d)
      .replace(" ", "T");
  } catch {
    return iso;
  }
}

function summarizeEntity(s: HaState, meta?: HaEntityMeta) {
  const friendlyName = typeof s.attributes?.friendly_name === "string" ? s.attributes.friendly_name : undefined;
  const unit = typeof s.attributes?.unit_of_measurement === "string" ? s.attributes.unit_of_measurement : undefined;
  return {
    entity_id: s.entity_id,
    state: s.state,
    ...(friendlyName ? { name: friendlyName } : {}),
    ...(unit ? { unit } : {}),
    ...(meta?.areaName ? { area: meta.areaName } : {}),
    ...(meta?.deviceName ? { device: meta.deviceName } : {}),
  };
}

export async function executeHaTool(
  tool: string,
  rawArgs: unknown,
  cfg: HaConfig,
  client: HaClient,
  helpers: Pick<PluginHelpers, "externalText">,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};

  switch (tool) {
    case "ha_list_entities": {
      let states = await client.getStates(signal);
      states = states.filter((s) => !entityFilterViolation(s.entity_id, cfg));

      const entityIdsArg = Array.isArray(args.entity_ids) ? args.entity_ids.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [];
      let registries = new Map<string, HaEntityMeta>();

      if (entityIdsArg.length > 0) {
        const wanted = new Set(entityIdsArg);
        states = states.filter((s) => wanted.has(s.entity_id.toLowerCase()));
      } else {
        const domain = typeof args.domain === "string" ? args.domain.trim().toLowerCase() : "";
        const area = typeof args.area === "string" ? args.area.trim().toLowerCase() : "";
        const name = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";

        if (domain) {
          states = states.filter((s) => s.entity_id.toLowerCase().startsWith(`${domain}.`));
        }
        if (area) {
          registries = await client.fetchRegistries(signal);
          if (registries.size > 0) {
            states = states.filter((s) => {
              const meta = registries.get(s.entity_id);
              return (
                !!meta?.areaName?.toLowerCase().includes(area) ||
                !!meta?.areaId?.toLowerCase().includes(area)
              );
            });
          } else {
            // レジストリ取得失敗時は friendly_name / entity_id の部分一致へフォールバック
            states = states.filter((s) => {
              const fn = String(s.attributes?.friendly_name ?? "").toLowerCase();
              return fn.includes(area) || s.entity_id.toLowerCase().includes(area);
            });
          }
        }
        if (name) {
          states = states.filter((s) => {
            const fn = String(s.attributes?.friendly_name ?? "").toLowerCase();
            return fn.includes(name) || s.entity_id.toLowerCase().includes(name);
          });
        }
      }

      const total = states.length;
      const requestedMax = args.max !== undefined ? Number(args.max) : cfg.maxEntities;
      const cap = requestedMax !== undefined && Number.isFinite(requestedMax) && requestedMax > 0 ? Math.floor(requestedMax) : undefined;
      const truncated = cap !== undefined && total > cap;
      const limited = truncated ? states.slice(0, cap) : states;

      return okJson(
        {
          count: limited.length,
          total,
          ...(truncated ? { truncated: true, note: "件数が上限を超えました。domain・area・name で絞り込むか max を増やしてください。" } : {}),
          entities: limited.map((s) => summarizeEntity(s, registries.get(s.entity_id))),
        },
        helpers,
      );
    }

    case "ha_get_state": {
      const entityId = typeof args.entity_id === "string" ? args.entity_id.trim() : "";
      if (!entityId) return errText("必須の引数 entity_id を指定してください");
      if (!ENTITY_ID_RE.test(entityId)) return errText(`entity_id の形式が不正です: ${entityId}`);
      const violation = entityFilterViolation(entityId, cfg);
      if (violation) return errText(violation);

      const [state, tz] = await Promise.all([client.getState(entityId, signal), client.getTimeZone(signal)]);
      const lastChangedLocal = formatLocalTimestamp(state.last_changed, tz);
      const lastUpdatedLocal = formatLocalTimestamp(state.last_updated, tz);
      const lastTriggeredLocal = formatLocalTimestamp(state.attributes?.last_triggered, tz);

      return okJson(
        {
          entity_id: state.entity_id,
          state: state.state,
          attributes: state.attributes,
          last_changed: state.last_changed,
          last_updated: state.last_updated,
          ...(lastChangedLocal ? { last_changed_local: lastChangedLocal } : {}),
          ...(lastUpdatedLocal ? { last_updated_local: lastUpdatedLocal } : {}),
          ...(lastTriggeredLocal ? { last_triggered_local: lastTriggeredLocal } : {}),
          time_zone: tz,
        },
        helpers,
      );
    }

    case "ha_list_services": {
      const domainFilter = typeof args.domain === "string" ? args.domain.trim().toLowerCase() : "";
      const all = await client.getServices(signal);
      const filtered = all
        .filter((d) => !BLOCKED_DOMAINS.has(d.domain))
        .filter((d) => !domainFilter || d.domain === domainFilter)
        .map((d) => ({
          domain: d.domain,
          ...(cfg.blockLocks && d.domain === "lock" ? { blocked: true, note: "設定により鍵（lock）の操作は禁止されています" } : {}),
          services: Object.fromEntries(
            Object.entries(d.services).map(([svcName, def]) => [
              svcName,
              {
                ...(def.name ? { name: def.name } : {}),
                ...(def.description ? { description: def.description } : {}),
                ...(def.fields ? { fields: Object.keys(def.fields) } : {}),
              },
            ]),
          ),
        }));
      return okJson({ count: filtered.length, domains: filtered }, helpers);
    }

    case "ha_call_service": {
      const checked = validateServiceCall(args, cfg);
      if (!checked.ok) return errText(checked.error);
      const { domain, service, payload, targets } = checked.call;

      // allowIndirectTargets が有効でも blockLocks が有効な場合、対象エリア・デバイスに鍵が含まれないか確認する
      if (cfg.blockLocks && targets.indirectKeys.size > 0) {
        const registries = await client.fetchRegistries(signal);
        if (registries.size === 0) {
          return errText("鍵（lock）が含まれないことを確認できないため、間接ターゲットでの操作を中止しました。個別の entity_id を指定してください。");
        }
        const targetAreas = new Set(targets.indirectValues.get("area_id") ?? []);
        const targetDevices = new Set(targets.indirectValues.get("device_id") ?? []);
        const hasOtherIndirect = [...targets.indirectKeys].some((k) => k !== "area_id" && k !== "device_id");
        if (hasOtherIndirect) {
          return errText("鍵（lock）が含まれないことを確認できないため、floor_id / label_id での操作を中止しました。個別の entity_id を指定してください。");
        }
        for (const [eid, meta] of registries) {
          if (!eid.startsWith("lock.")) continue;
          if ((meta.areaId && targetAreas.has(meta.areaId.toLowerCase())) || (meta.deviceId && targetDevices.has(meta.deviceId.toLowerCase()))) {
            return errText(`指定された対象に鍵（${eid}）が含まれるため、操作を中止しました。`);
          }
        }
      }

      const response = await client.callService(domain, service, payload, signal);
      const changed = Array.isArray(response)
        ? (response as HaState[]).map((s) => ({ entity_id: s.entity_id, state: s.state }))
        : response;

      return okJson({ ok: true, domain, service, target: payload.entity_id ?? null, result: changed }, helpers);
    }

    default:
      return errText(`未対応の道具です: ${tool}`);
  }
}
