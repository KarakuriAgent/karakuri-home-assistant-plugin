import type { ToolAssessment } from "@karakuri/plugin-sdk";

export interface HaConfig {
  url: string;
  blockLocks: boolean;
  allowIndirectTargets: boolean;
  entityAllowlist: string[];
  entityDenylist: string[];
  maxEntities?: number;
}

export const DEFAULT_HA_CONFIG: HaConfig = {
  url: "",
  blockLocks: true,
  allowIndirectTargets: false,
  entityAllowlist: [],
  entityDenylist: [],
};

/** Home Assistant の有効な entity_id（例: light.living_room） */
export const ENTITY_ID_RE = /^[a-z_][a-z0-9_]*\.[a-z0-9_]+$/;

/** パストラバーサルや改行混入を防ぐため [a-z][a-z0-9_]* のみ許可 */
export const SERVICE_NAME_RE = /^[a-z][a-z0-9_]*$/;

/** 任意コマンド実行・コンテナ操作・SSRF を許す危険ドメイン（常時遮断） */
export const BLOCKED_DOMAINS = new Set([
  "shell_command",
  "command_line",
  "python_script",
  "pyscript",
  "hassio",
  "rest_command",
]);

/** 間接的にエンティティを選択するターゲットキー */
export const INDIRECT_TARGET_KEYS = new Set(["area_id", "device_id", "floor_id", "label_id"]);

/** エンティティを指定しないサービス（通知系） */
const NON_ENTITY_DOMAINS = new Set(["notify", "persistent_notification"]);

const SCRIPT_BUILTIN_SERVICES = new Set(["turn_on", "turn_off", "toggle", "reload"]);

/** 複数ドメインを横断して操作できるドメイン */
const CROSS_DOMAIN_SERVICES = new Set(["homeassistant"]);

function parsePatternList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function parseHaConfig(raw: Record<string, unknown>, makeInvalid: (msg: string) => Error): Record<string, unknown> {
  const urlRaw = typeof raw.url === "string" ? raw.url.trim() : "";
  if (!urlRaw) throw makeInvalid("Home Assistant の URL を入力してください");
  let parsed: URL;
  try {
    parsed = new URL(urlRaw);
  } catch {
    throw makeInvalid("URL の形式が正しくありません（例: http://homeassistant.local:8123）");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw makeInvalid("URL は http:// または https:// で始めてください");
  }
  const url = urlRaw.replace(/\/+$/, "");

  const blockLocks = raw.blockLocks === undefined ? true : Boolean(raw.blockLocks);
  const allowIndirectTargets = raw.allowIndirectTargets === undefined ? false : Boolean(raw.allowIndirectTargets);
  const entityAllowlist = typeof raw.entityAllowlist === "string" ? raw.entityAllowlist.trim() : "";
  const entityDenylist = typeof raw.entityDenylist === "string" ? raw.entityDenylist.trim() : "";

  let maxEntities: number | undefined;
  if (raw.maxEntities !== undefined && raw.maxEntities !== "" && raw.maxEntities !== null) {
    const n = Number(raw.maxEntities);
    if (!Number.isInteger(n) || n < 1 || n > 5000) {
      throw makeInvalid("maxEntities は 1〜5000 の整数で指定してください");
    }
    maxEntities = n;
  }

  return {
    url,
    blockLocks,
    allowIndirectTargets,
    ...(entityAllowlist ? { entityAllowlist } : {}),
    ...(entityDenylist ? { entityDenylist } : {}),
    ...(maxEntities !== undefined ? { maxEntities } : {}),
  };
}

export function toHaConfig(raw: Record<string, unknown>): HaConfig {
  return {
    url: typeof raw.url === "string" ? raw.url.replace(/\/+$/, "") : "",
    blockLocks: raw.blockLocks === undefined ? true : Boolean(raw.blockLocks),
    allowIndirectTargets: raw.allowIndirectTargets === undefined ? false : Boolean(raw.allowIndirectTargets),
    entityAllowlist: parsePatternList(raw.entityAllowlist),
    entityDenylist: parsePatternList(raw.entityDenylist),
    ...(typeof raw.maxEntities === "number" && raw.maxEntities > 0 ? { maxEntities: raw.maxEntities } : {}),
  };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`);
}

/** entity_id がパターン（完全一致・* グロブ・末尾区切りのファミリー前方一致）に合うか */
export function entityMatches(entityId: string, patterns: string[]): boolean {
  const id = entityId.toLowerCase();
  for (const pat of patterns) {
    if (!pat) continue;
    if (id === pat || globToRegExp(pat).test(id)) return true;
    const last = pat[pat.length - 1];
    if (last === "*" || last === "." || last === "_") {
      const base = pat.replace(/[*._]+$/, "");
      if (base && id.startsWith(base) && (id.length === base.length || id[base.length] === "." || id[base.length] === "_")) {
        return true;
      }
    }
  }
  return false;
}

/** allow/deny リストによる拒否理由（許可なら undefined） */
export function entityFilterViolation(entityId: string, cfg: Pick<HaConfig, "entityAllowlist" | "entityDenylist">): string | undefined {
  if (cfg.entityDenylist.length && entityMatches(entityId, cfg.entityDenylist)) {
    return `${entityId} は除外リスト（entityDenylist）により制限されています`;
  }
  if (cfg.entityAllowlist.length && !entityMatches(entityId, cfg.entityAllowlist)) {
    return `${entityId} は許可リスト（entityAllowlist）に含まれていません`;
  }
  return undefined;
}

export function normalizeIdList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  if (Array.isArray(value)) {
    return value.flatMap((v) => normalizeIdList(v));
  }
  const s = String(value).trim().toLowerCase();
  return s ? [s] : [];
}

function isEntityKey(key: string): boolean {
  return key === "entity_id" || key === "entities" || key === "snapshot_entities" || key.endsWith("_entity_id") || key.endsWith("_entity_ids");
}

/** 値のどこかに lock.* への言及があるか再帰的に検査する */
export function mentionsLock(value: unknown): boolean {
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .some((s) => s.startsWith("lock."));
  }
  if (Array.isArray(value)) return value.some((v) => mentionsLock(v));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => mentionsLock(k) || mentionsLock(v));
  }
  return false;
}

export interface CollectedTargets {
  entityIds: Set<string>;
  indirectKeys: Set<string>;
  indirectValues: Map<string, string[]>;
  hasAll: boolean;
  mentionsLock: boolean;
}

export function collectServiceTargets(payload: Record<string, unknown>): CollectedTargets {
  const entityIds = new Set<string>();
  const indirectKeys = new Set<string>();
  const indirectValues = new Map<string, string[]>();

  const walk = (obj: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || value === null || value === "") continue;
      if (Array.isArray(value) && value.length === 0) continue;
      if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;

      if (INDIRECT_TARGET_KEYS.has(key)) {
        indirectKeys.add(key);
        const vals = normalizeIdList(value);
        if (vals.length) indirectValues.set(key, [...(indirectValues.get(key) ?? []), ...vals]);
      } else if (isEntityKey(key)) {
        const list = typeof value === "object" && !Array.isArray(value) ? Object.keys(value as Record<string, unknown>) : value;
        for (const e of normalizeIdList(list)) entityIds.add(e);
      } else if (typeof value === "object" && !Array.isArray(value)) {
        walk(value as Record<string, unknown>);
      }
    }
  };

  walk(payload);
  const hasAll = entityIds.has("all");
  return {
    entityIds,
    indirectKeys,
    indirectValues,
    hasAll,
    mentionsLock: [...entityIds].some((e) => e.startsWith("lock.")) || mentionsLock(payload),
  };
}

export function parseDataArg(raw: unknown): { ok: true; data: Record<string, unknown> | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, data: undefined };
  let value = raw;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { ok: true, data: undefined };
    try {
      value = JSON.parse(trimmed);
    } catch (e) {
      return { ok: false, error: `data の JSON を解釈できません: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "data は JSON オブジェクトで指定してください" };
  }
  return { ok: true, data: value as Record<string, unknown> };
}

export function buildServicePayload(entityId: unknown, data: Record<string, unknown> | undefined): Record<string, unknown> {
  const payload: Record<string, unknown> = data ? { ...data } : {};
  if (entityId !== undefined && entityId !== null && entityId !== "") {
    payload.entity_id = entityId;
  }
  return payload;
}

export interface ParsedServiceCall {
  domain: string;
  service: string;
  payload: Record<string, unknown>;
  targets: CollectedTargets;
}

/** ToolGate の assess() 用。引数の内容から禁止・承認に引き上げる */
export function assessCallService(args: unknown, cfg: Pick<HaConfig, "blockLocks" | "allowIndirectTargets" | "entityAllowlist" | "entityDenylist">): ToolAssessment | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { atLeast: "deny", reasons: ["引数が不正です"] };
  }
  const a = args as Record<string, unknown>;
  const domain = typeof a.domain === "string" ? a.domain.trim().toLowerCase() : "";
  const service = typeof a.service === "string" ? a.service.trim().toLowerCase() : "";

  if (!domain || !service || !SERVICE_NAME_RE.test(domain) || !SERVICE_NAME_RE.test(service)) {
    return { atLeast: "deny", reasons: ["domain と service の形式が不正です"] };
  }
  if (BLOCKED_DOMAINS.has(domain)) {
    return { atLeast: "deny", reasons: [`セキュリティ上の理由でドメイン '${domain}' は禁止されています`] };
  }

  const parsedData = parseDataArg(a.data);
  if (!parsedData.ok) {
    return { atLeast: "deny", reasons: [parsedData.error] };
  }
  const payload = buildServicePayload(a.entity_id, parsedData.data);
  const targets = collectServiceTargets(payload);

  // 鍵（lock）の操作検査
  const isLockTarget = domain === "lock" || targets.mentionsLock;
  if (isLockTarget) {
    if (cfg.blockLocks) {
      return { atLeast: "deny", reasons: ["鍵（lock）の操作は設定で禁止されています"] };
    }
    return { atLeast: "ask", reasons: ["鍵（lock）を操作する呼び出しです"] };
  }

  // 一括指定（all）・間接ターゲット（area_id 等）・横断ドメインの対象なし呼び出し
  const hasIndirect = targets.indirectKeys.size > 0;
  const crossWithoutEntity = CROSS_DOMAIN_SERVICES.has(domain) && targets.entityIds.size === 0;
  if (targets.hasAll || hasIndirect || crossWithoutEntity) {
    if (!cfg.allowIndirectTargets) {
      return {
        atLeast: "deny",
        reasons: ["一括指定（all）や部屋・デバイス単位の間接指定は設定で禁止されています。個別の entity_id を指定してください"],
      };
    }
    if (cfg.blockLocks && (targets.hasAll || CROSS_DOMAIN_SERVICES.has(domain))) {
      return {
        atLeast: "deny",
        reasons: ["鍵（lock）が巻き込まれる可能性があるため、この一括操作は禁止されています"],
      };
    }
    return { atLeast: "ask", reasons: ["複数の機器に影響する指定が含まれています"] };
  }

  // allowlist / denylist が設定されている場合の検査
  if (cfg.entityAllowlist.length || cfg.entityDenylist.length) {
    const checkIds = new Set([...targets.entityIds].filter((e) => e !== "none"));
    if (domain === "script" && !SCRIPT_BUILTIN_SERVICES.has(service)) checkIds.add(`script.${service}`);
    if (checkIds.size === 0 && !NON_ENTITY_DOMAINS.has(domain)) {
      return { atLeast: "deny", reasons: ["エンティティ制限が有効なため、対象 entity_id を明示してください"] };
    }
    for (const eid of checkIds) {
      const v = entityFilterViolation(eid, cfg);
      if (v) return { atLeast: "deny", reasons: [v] };
    }
  }

  return undefined;
}

/** execute() 直前の厳格検証。問題があればエラー文を返す */
export function validateServiceCall(args: unknown, cfg: HaConfig): { ok: true; call: ParsedServiceCall } | { ok: false; error: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { ok: false, error: "引数はオブジェクトで指定してください" };
  }
  const a = args as Record<string, unknown>;
  const domain = typeof a.domain === "string" ? a.domain.trim().toLowerCase() : "";
  const service = typeof a.service === "string" ? a.service.trim().toLowerCase() : "";

  if (!domain || !service) {
    return { ok: false, error: "必須の引数 domain と service を指定してください" };
  }
  if (!SERVICE_NAME_RE.test(domain)) {
    return { ok: false, error: `domain の形式が不正です: ${domain}` };
  }
  if (!SERVICE_NAME_RE.test(service)) {
    return { ok: false, error: `service の形式が不正です: ${service}` };
  }
  if (BLOCKED_DOMAINS.has(domain)) {
    return { ok: false, error: `セキュリティ上の理由でドメイン '${domain}' の操作は禁止されています` };
  }

  const parsedData = parseDataArg(a.data);
  if (!parsedData.ok) return { ok: false, error: parsedData.error };

  // entity_id の形式検証（文字列・配列の両方に対応）
  if (a.entity_id !== undefined && a.entity_id !== null && a.entity_id !== "") {
    const ids = normalizeIdList(a.entity_id);
    if (ids.length === 0) return { ok: false, error: "entity_id が空です" };
    for (const eid of ids) {
      if (eid === "all" || eid === "none") continue;
      if (!ENTITY_ID_RE.test(eid)) {
        return { ok: false, error: `entity_id の形式が不正です: ${eid}` };
      }
    }
  }

  const payload = buildServicePayload(a.entity_id, parsedData.data);
  const targets = collectServiceTargets(payload);

  if (cfg.blockLocks) {
    if (domain === "lock" || targets.mentionsLock) {
      return {
        ok: false,
        error: "鍵（lock）の操作は禁止されています。状態の確認（ha_get_state / ha_list_entities）のみ行い、操作はユーザー自身に Home Assistant アプリで行ってもらってください。",
      };
    }
    if (targets.hasAll && (CROSS_DOMAIN_SERVICES.has(domain) || !cfg.allowIndirectTargets)) {
      return {
        ok: false,
        error: "entity_id: 'all' の一括操作は禁止されています。操作する機器の entity_id を個別に指定してください。",
      };
    }
    if (CROSS_DOMAIN_SERVICES.has(domain) && targets.entityIds.size === 0) {
      return {
        ok: false,
        error: `${domain}.${service} は対象を明示せずに呼べません。操作する機器の entity_id を指定してください。`,
      };
    }
  }

  if (!cfg.allowIndirectTargets && (targets.hasAll || targets.indirectKeys.size > 0)) {
    const what = targets.hasAll ? "entity_id: 'all'" : [...targets.indirectKeys].sort().join(", ");
    return {
      ok: false,
      error: `${what} による一括・間接指定は設定で禁止されています。ha_list_entities で確認した個別の entity_id を指定してください。`,
    };
  }

  // allowlist / denylist チェック
  if (cfg.entityAllowlist.length || cfg.entityDenylist.length) {
    if (targets.indirectKeys.size > 0) {
      return {
        ok: false,
        error: `エンティティ制限が有効なため、${[...targets.indirectKeys].sort().join(", ")} による間接指定はできません。`,
      };
    }
    if (targets.hasAll) {
      return { ok: false, error: "エンティティ制限が有効なため、entity_id: 'all' は使用できません。" };
    }
    const checkIds = new Set([...targets.entityIds].filter((e) => e !== "none"));
    if (domain === "script" && !SCRIPT_BUILTIN_SERVICES.has(service)) checkIds.add(`script.${service}`);
    if (checkIds.size === 0 && !NON_ENTITY_DOMAINS.has(domain)) {
      return { ok: false, error: "エンティティ制限が有効なため、対象 entity_id を指定してください。" };
    }
    for (const eid of [...checkIds].sort()) {
      const v = entityFilterViolation(eid, cfg);
      if (v) return { ok: false, error: v };
    }
  }

  return { ok: true, call: { domain, service, payload, targets } };
}
