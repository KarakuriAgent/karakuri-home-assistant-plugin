import type { KarakuriPlugin, ToolDriver, ToolProviderRuntime } from "@karakuri/plugin-sdk";
import { HaClient, type HaClientOptions } from "./client.js";
import { assessCallService, DEFAULT_HA_CONFIG, type HaConfig, parseHaConfig, toHaConfig } from "./safety.js";
import { executeHaTool, HA_TOOL_DEFINITIONS } from "./tools.js";

export type { HaConfig } from "./safety.js";
export { HaClient } from "./client.js";

export interface HomeAssistantDriverOptions {
  /** テスト用：HaClient 生成の差し替え */
  createClient?: (opts: HaClientOptions) => HaClient;
}

export interface HaDriverHelpers {
  invalid(message: string, details?: unknown): Error;
  externalText(body: string): string;
}

const fallbackHelpers: HaDriverHelpers = {
  invalid: (msg) => new Error(msg),
  externalText: (body) => body,
};

export function createHomeAssistantDriver(
  helpers: HaDriverHelpers = fallbackHelpers,
  opts: HomeAssistantDriverOptions = {},
): ToolDriver {
  // multiple: false のため提供元は最大 1 件。最新の設定を保持して assess() でも参照する（初期値は安全側）
  let currentCfg: HaConfig = { ...DEFAULT_HA_CONFIG };

  const makeClient = async (p: ToolProviderRuntime) => {
    const cfg = toHaConfig(p.config);
    currentCfg = cfg;
    const token = (await p.secret("token"))?.trim();
    if (!cfg.url) throw helpers.invalid("Home Assistant の URL が設定されていません");
    if (!token) throw helpers.invalid("Home Assistant の Long-Lived Access Token が設定されていません");
    const factory = opts.createClient ?? ((o: HaClientOptions) => new HaClient(o));
    return { cfg, client: factory({ url: cfg.url, token }) };
  };

  return {
    kind: "homeassistant",
    label: "Home Assistant",
    description: "Home Assistant の機器一覧・状態取得・サービス一覧・操作（鍵操作の禁止に対応）",
    multiple: false,
    fields: [
      {
        name: "url",
        label: "接続先 URL",
        type: "url",
        required: true,
        hint: "例: http://homeassistant.local:8123 または https://ha.example.com",
      },
      {
        name: "token",
        label: "Long-Lived Access Token",
        type: "secret",
        required: true,
        hint: "Home Assistant のプロフィール画面で発行した長期アクセストークン（暗号化して保管されます）",
      },
      {
        name: "blockLocks",
        label: "鍵（lock）の操作を禁止する",
        type: "boolean",
        hint: "オン（既定）にすると、鍵の状態確認だけ許可し、lock の操作や鍵を巻き込む一括操作を禁止します",
      },
      {
        name: "allowIndirectTargets",
        label: "一括・間接指定（all / area_id 等）を許可する",
        type: "boolean",
        hint: "オフ（既定）にすると、ha_call_service は明示的な entity_id 指定のみ受け付けます",
      },
      {
        name: "entityAllowlist",
        label: "許可するエンティティ（任意）",
        type: "text",
        hint: "カンマ区切り（例: light.*,climate.*）。空ならすべて対象",
      },
      {
        name: "entityDenylist",
        label: "除外するエンティティ（任意）",
        type: "text",
        hint: "カンマ区切り（例: sensor.old_*）。許可リストより優先して常に除外します",
      },
      {
        name: "maxEntities",
        label: "一覧の既定上限件数（任意）",
        type: "number",
        hint: "ha_list_entities が返す最大件数（1〜5000）",
      },
    ],

    parseConfig(raw) {
      const parsed = parseHaConfig(raw, helpers.invalid);
      currentCfg = toHaConfig(parsed);
      return parsed;
    },

    async discover(p, signal) {
      const { client } = await makeClient(p);
      await client.ping(signal);
      return HA_TOOL_DEFINITIONS;
    },

    assess(tool, args) {
      if (tool !== "ha_call_service") return undefined;
      return assessCallService(args, currentCfg);
    },

    async execute(p, tool, args, ctx) {
      const { cfg, client } = await makeClient(p);
      return executeHaTool(tool, args, cfg, client, helpers, ctx.signal);
    },
  };
}

const plugin: KarakuriPlugin = {
  setup(ctx) {
    ctx.registerToolDriver(createHomeAssistantDriver(ctx.helpers));
    ctx.logger.info("Home Assistant driver registered");
  },
};

export default plugin;
