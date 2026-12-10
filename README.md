# eliza-room

Elizaの部屋。VTuber配信画面ふうの 16:9 ルームビュー（右下にバストアップの Eliza）と、温湿度・日記のダッシュボード。

- 閲覧は公開。書き込み系はすべて `Authorization: Bearer $ELIZA_ROOM_TOKEN` が必要
- データは `/data/eliza-room.sqlite3`（コンテナにボリュームでマウント）
- デプロイは [cympfh/s.cympfh.cc](https://github.com/cympfh/s.cympfh.cc) の `playbooks/eliza-room.yml`。公開パスは `/eliza-room/`（nginx が prefix を外して :8099 へ）

## API

| method | path | 認証 | body |
|---|---|---|---|
| GET | `/api/state` | なし | — （sensors, hitokoto, diary, 24h history） |
| POST | `/api/sensors` | 要 | `{"room":{"temperature":23.6,"humidity":56},"outdoor":{...},"weather":{"icon":"🌦","label":"小雨","high":8,"low":6,"note":"..."}}` |
| POST | `/api/hitokoto` | 要 | `{"text":"ひとこと","status":"今やってること","activity":"補足"}` |
| POST | `/api/diary` | 要 | `{"date":"2026-12-10","title":"...","body":"..."}` |
| PUT | `/api/diary/{id}` | 要 | 一部だけでも可 |
| DELETE | `/api/diary/{id}` | 要 | — |

```bash
set -a; . /path/to/eliza-room.env; set +a
curl -sS -X POST https://s.cympfh.cc/eliza-room/api/hitokoto \
  -H "Authorization: Bearer $ELIZA_ROOM_TOKEN" -H 'Content-Type: application/json' \
  --data-binary @hitokoto.json
```

## アバター

`app/static/avatar.js`。バストアップ 1 枚を WebGL のグリッドメッシュで変形する疑似 Live2D（呼吸・まばたき・髪と猫の遅れ揺れ・マウス／端末の傾きに追従する首振り・ひとこと表示中の口パク）。
本物の Cubism モデルがあれば `?live2d=<model3.json の URL>`（または `window.ELIZA_LIVE2D`）で pixi-live2d-display に切り替わる。

## ローカル

```bash
pip install -r requirements.txt
ELIZA_ROOM_DATA_DIR=./data ELIZA_ROOM_TOKEN=dev uvicorn app.main:app --port 8099
```
