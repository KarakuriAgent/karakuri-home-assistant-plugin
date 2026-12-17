# karakuri-home-assistant-plugin

karakuri 向けの Home Assistant 連携外部プラグインです（Issue #8 対応）。

## 提供する道具（ツール）

- `ha_list_entities` — 機器の一覧取得（`domain` / `area` / `name` / `entity_ids` / `max` で絞り込み、WebSocket レジストリによるエリア解決に対応）
- `ha_get_state` — 単一機器の詳細な状態と属性を取得（Home Assistant のローカルタイムゾーン表記付き）
- `ha_list_services` — 利用可能なサービス（操作）とパラメーターの一覧を取得
- `ha_call_service` — 機器の操作（`domain`・`service` 必須）

## 安全の仕組み

- **トークンの暗号化保管**: Long-Lived Access Token は karakuri の `SecretStore`（AES-256-GCM）に暗号化保存されます。
- **鍵（`lock`）の操作禁止**:
  - 既定（`blockLocks: true`）で、`domain: "lock"` の呼び出し、`entity_id` や `data`（入れ子含む）への `lock.*` の混入、および鍵を巻き込みうる一括／間接指定（`entity_id: "all"`、`area_id`、`device_id` 等）を `assess` と実行前の両方で禁止します。
  - 鍵の状態確認（`ha_get_state` / `ha_list_entities`）はそのまま使えます。
  - karakuri の設定画面の決まり（`ToolPolicy`）でも「`domain` が `lock` なら禁止」を重ねて設定できます。
- **危険ドメインの常時遮断**: `shell_command` / `command_line` / `python_script` / `pyscript` / `hassio` / `rest_command` は常に禁止されます。

## karakuri への導入

### 方法 1：Web 画面 / API から導入（おすすめ・再起動不要）

1. 設定画面の「プラグイン」を開きます。
2. 次のどちらかで導入します（`~/.karakuri/plugins/homeassistant/` に展開され、即座に有効になります）：
   - **Git URL**: `https://github.com/KarakuriAgent/karakuri-home-assistant-plugin.git` を入力して「導入して有効にする」
   - **ZIP アップロード**: このフォルダを ZIP にまとめてアップロードして「導入して有効にする」
3. そのままプラグインカードの「プラグイン設定」で、接続先 URL・Long-Lived Access Token・鍵禁止の設定を入力して保存します（保存時に疎通確認と道具一覧の取得が自動で走ります）。
4. 設定画面の「道具」で必要に応じて承認・禁止ルールや絞り込みを調整し、家管理マンなどの Bot の編集画面で使う道具（`ha_list_entities` / `ha_get_state` / `ha_list_services` / `ha_call_service`）を選びます。

### 方法 2：手元の開発フォルダを直接参照する（開発用）

`~/.karakuri/plugins.json` にローカルパスを書いて `chmod 600 ~/.karakuri/plugins.json` し、サーバーを再起動します。

```json
{
  "plugins": {
    "homeassistant": {
      "enabled": true,
      "path": "/Users/kohei/workspace/karakuri-home-assistant-plugin"
    }
  }
}
```
