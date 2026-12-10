# eliza-room

Elizaの部屋。VTuber配信画面ふうの 16:9 ルームビュー（右下にバストアップの Eliza）と、温湿度・日記のダッシュボード。

- 閲覧は公開。書き込み系はすべて `Authorization: Bearer $ELIZA_ROOM_TOKEN` が必要
- データは `/data/eliza-room.sqlite3`（コンテナにボリュームでマウント）
- デプロイは [cympfh/s.cympfh.cc](https://github.com/cympfh/s.cympfh.cc) の `playbooks/eliza-room.yml`。公開パスは `/eliza-room/`（nginx が prefix を外して :8099 へ）

## API

| method | path | 認証 | body |
|---|---|---|---|
| GET | `/api/state` | なし | — （sensors, hitokoto, diary（最新10件まで）, diary_total, 24h history） |
| GET | `/api/diary` | なし | — 日記を新しい順に 1 ページずつ。`limit`（既定10, 最大50）`offset` `before=<id>`（その id より古いものから）`month=YYYY-MM` `id=<id>` / `date=YYYY-MM-DD`（その記事があるページへ移動）。返り値は `entries, total, grand_total, limit, offset, page, pages, has_more, next_before, month, target` |
| GET | `/api/diary/months` | なし | — `{"months":[{"month":"2026-12","count":10}, ...]}` 新しい月から |

隠しノート側: `GET /<slug>/api/entries` はページング用のパラメータ（`limit` `offset` `before` `month` `id` `date`）を付けなければ従来どおり全件 `{"entries":[...]}`。付けると上と同じページ形式。`GET /<slug>/api/entries/months` は月ごとの件数。

画面のリンク: 表は `?id=<id>` または `#YYYY-MM-DD`、裏も同じ（`?page=<n>&month=YYYY-MM` でページ・月も指定できる）。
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

`app/static/avatar.js`。バストアップを WebGL のグリッドメッシュで変形する疑似 Live2D（呼吸・まばたき（目は eye-open 0..1 のレイヤー式: 白目・虹彩・上まつげ・下まつげ・まぶた肌、`tools/eyes/` 参照）・髪と猫の遅れ揺れ・マウス／端末の傾きに追従する首振り・ひとこと表示中の口パク）。
本物の Cubism モデルがあれば `?live2d=<model3.json の URL>`（または `window.ELIZA_LIVE2D`）で pixi-live2d-display に切り替わる。

## ローカル

```bash
pip install -r requirements.txt
ELIZA_ROOM_DATA_DIR=./data ELIZA_ROOM_TOKEN=dev uvicorn app.main:app --port 8099
```

## 背景の切り替え

`app/static/bg.js` が JST の時間帯と `api/state` の天気から `app/static/assets/bg/*.webp` を選んでクロスフェードする。
- 時間帯: 朝 5-10 / 昼 10-16 / 夕方 16-18:30 / 夜 それ以外（11-2月は 6-10 / 10-15:30 / 15:30-17:15 / 夜、3・10月は夕方 16-18）
- 天気: 雪 → 雪 / `raining` か 雨・雷 → 雨 / それ以外（くもり・不明含む）→ 晴れ
- 雪は昼系(朝・昼)=day-snow、夕方・夜=night-snow
- 失敗時は元の `room.jpg` のまま。`?bg=night-rain` で固定表示（`?bg=original` で無効）
- 5分ごとに天気を取得、1分ごとに時間帯を再評価
