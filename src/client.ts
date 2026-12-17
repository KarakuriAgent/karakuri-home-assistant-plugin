export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
}

export interface HaServiceDomain {
  domain: string;
  services: Record<string, { name?: string; description?: string; fields?: Record<string, unknown> }>;
}

export interface HaEntityMeta {
  areaId?: string;
  areaName?: string;
  deviceId?: string;
  deviceName?: string;
}

export interface HaClientOptions {
  url: string;
  token: string;
  fetchFn?: typeof fetch;
  /** テスト用：WebSocket レジストリ取得の差し替え */
  fetchRegistriesFn?: (signal?: AbortSignal) => Promise<Map<string, HaEntityMeta>>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 15_000;

export class HaClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly fetchRegistriesFn?: (signal?: AbortSignal) => Promise<Map<string, HaEntityMeta>>;
  private readonly timeoutMs: number;
  private cachedTimeZone?: string;

  constructor(opts: HaClientOptions) {
    this.baseUrl = opts.url.replace(/\/+$/, "");
    this.token = opts.token;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.fetchRegistriesFn = opts.fetchRegistriesFn;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Home Assistant への接続が時間切れになりました")), this.timeoutMs);
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        throw new Error(`Home Assistant がリダイレクト（HTTP ${res.status}）を返しました。正しい接続先 URL を設定してください`);
      }
      if (res.status === 401) {
        throw new Error("Home Assistant の認証に失敗しました（HTTP 401）。Long-Lived Access Token を確認してください");
      }
      if (res.status === 404) {
        throw new Error(`対象が見つかりません（HTTP 404: ${path}）`);
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        throw new Error(`Home Assistant がエラーを返しました（HTTP ${res.status}${text ? `: ${text}` : ""}）`);
      }
      const text = await res.text();
      return text ? (JSON.parse(text) as T) : (undefined as T);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** 接続と認証の確認 */
  async ping(signal?: AbortSignal): Promise<{ message?: string }> {
    return this.request<{ message?: string }>("GET", "/api/", undefined, signal);
  }

  /** インスタンスのタイムゾーンを取得（失敗時はローカルのタイムゾーン） */
  async getTimeZone(signal?: AbortSignal): Promise<string> {
    if (this.cachedTimeZone) return this.cachedTimeZone;
    try {
      const cfg = await this.request<{ time_zone?: string }>("GET", "/api/config", undefined, signal);
      if (cfg?.time_zone) {
        this.cachedTimeZone = cfg.time_zone;
        return cfg.time_zone;
      }
    } catch {
      // タイムゾーン取得失敗は致命的ではない
    }
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  async getStates(signal?: AbortSignal): Promise<HaState[]> {
    return this.request<HaState[]>("GET", "/api/states", undefined, signal);
  }

  async getState(entityId: string, signal?: AbortSignal): Promise<HaState> {
    return this.request<HaState>("GET", `/api/states/${encodeURIComponent(entityId)}`, undefined, signal);
  }

  async getServices(signal?: AbortSignal): Promise<HaServiceDomain[]> {
    return this.request<HaServiceDomain[]>("GET", "/api/services", undefined, signal);
  }

  async callService(domain: string, service: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request<unknown>("POST", `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, payload, signal);
  }

  /**
   * Home Assistant の WebSocket API から area / device / entity レジストリを取得し、
   * entity_id -> エリア・デバイス情報のマップを作る。接続できなければ空マップを返す。
   */
  async fetchRegistries(signal?: AbortSignal): Promise<Map<string, HaEntityMeta>> {
    if (this.fetchRegistriesFn) return this.fetchRegistriesFn(signal);
    if (typeof globalThis.WebSocket !== "function") return new Map();

    const wsUrl = this.baseUrl.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://") + "/api/websocket";
    return new Promise<Map<string, HaEntityMeta>>((resolve) => {
      let settled = false;
      const done = (map: Map<string, HaEntityMeta>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        try {
          ws.close();
        } catch {}
        resolve(map);
      };

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch {
        resolve(new Map());
        return;
      }

      const onAbort = () => done(new Map());
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => done(new Map()), Math.min(this.timeoutMs, 8_000));

      let areas: { area_id: string; name: string }[] | undefined;
      let devices: { id: string; area_id?: string | null; name_by_user?: string | null; name?: string | null }[] | undefined;
      let entities: { entity_id: string; area_id?: string | null; device_id?: string | null }[] | undefined;

      const tryFinish = () => {
        if (!areas || !devices || !entities) return;
        const areaMap = new Map(areas.map((a) => [a.area_id, a.name]));
        const deviceMap = new Map(devices.map((d) => [d.id, d]));
        const out = new Map<string, HaEntityMeta>();
        for (const e of entities) {
          const dev = e.device_id ? deviceMap.get(e.device_id) : undefined;
          const areaId = e.area_id ?? dev?.area_id ?? undefined;
          const areaName = areaId ? areaMap.get(areaId) : undefined;
          const deviceName = (dev?.name_by_user || dev?.name) ?? undefined;
          if (areaId || areaName || e.device_id || deviceName) {
            out.set(e.entity_id, {
              ...(areaId ? { areaId } : {}),
              ...(areaName ? { areaName } : {}),
              ...(e.device_id ? { deviceId: e.device_id } : {}),
              ...(deviceName ? { deviceName } : {}),
            });
          }
        }
        done(out);
      };

      ws.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type?: string; id?: number; success?: boolean; result?: unknown };
          if (msg.type === "auth_required") {
            ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
          } else if (msg.type === "auth_ok") {
            ws.send(JSON.stringify({ id: 1, type: "config/area_registry/list" }));
            ws.send(JSON.stringify({ id: 2, type: "config/device_registry/list" }));
            ws.send(JSON.stringify({ id: 3, type: "config/entity_registry/list" }));
          } else if (msg.type === "auth_invalid") {
            done(new Map());
          } else if (msg.type === "result") {
            if (!msg.success) {
              done(new Map());
              return;
            }
            if (msg.id === 1) areas = (msg.result as typeof areas) ?? [];
            if (msg.id === 2) devices = (msg.result as typeof devices) ?? [];
            if (msg.id === 3) entities = (msg.result as typeof entities) ?? [];
            tryFinish();
          }
        } catch {
          done(new Map());
        }
      });

      ws.addEventListener("error", () => done(new Map()));
      ws.addEventListener("close", () => done(new Map()));
    });
  }
}
