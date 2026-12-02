# 設定ファイル

[English](config.md) | 日本語

> この文書は [英語版](config.md) の翻訳です。内容が食い違う場合は英語版に従います。

ジョブ、パイプライン、通知先の定義。運用リポジトリの `config/` に置く ([deployment.md](deployment.ja.md))。ローカル開発用のサンプルは `packages/local-stack/config`。初めてジョブを載せるときの手順は [adding-a-job.md](adding-a-job.ja.md)。PR でレビューし、main にマージすると dev に反映される。stg と prd には `deploy` ワークフローで反映する。コンソールや API からは定義を変えられない ([design.md](design.ja.md) §4)。許可したスケジュールはコンソールや API から一定時間だけ有効にできるが、これも定義は変えない ([スケジュールを一定時間だけ有効にする](#スケジュールを一定時間だけ有効にする))。

```
config/
  jobs/<name>.yaml            Job
  pipelines/<name>.yaml       Pipeline
  notifications/<name>.yaml   NotificationDestination
  envs/<env>.yaml             Environment (dev / stg / prd)
```

- ファイル名は `metadata.name` と同じにする。名前は英小文字、数字、ハイフンだけ。
- 文字列の中の `${NAME}` は、環境ファイルの `variables` で置き換わる。`${ENV}` は環境名になる。`$${NAME}` と書くと、そのまま `${NAME}` になる。
- 知らないキーはエラーになる (typo の検出のため)。

## 確認と反映

```sh
pnpm jojo validate                    # 構文と参照の検証 (AWS には触れない)。CI で全環境について実行する
```

PR では CI が `jojo diff` を環境ごとに実行し、差分を PR にコメントする。`diff` は AWS 側の確認もする:
- ジョブの Lambda / Task Definition が同じアカウント・リージョンにあり、タグ `job-jockey:managed=true` が付いていること
- ECS のタスクロール・実行ロールが、同じアカウントの IAM パス `/job-jockey/` の下にあること (`/job-jockey/system/` は不可)
- ECS のクラスターがあること
- 通知先のシークレットがあること

マージ後の `deploy` ワークフローは、`config/` しか変わっていなければ設定の反映だけを行う (Terraform は動かない)。

スケジュールは、Terraform が作る EventBridge Scheduler のグループ (このシステム専用) に入る。このグループに Terraform や手でスケジュールを足すと、DB にないものとして消される。

ローカルでは `pnpm dev:jojo diff --config-dir config` のように、MiniStack に対して試せる (README の「ローカル開発環境」を参照)。

## Job

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
  description: 日次レポートを作る # 任意
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  input: { reportType: daily } # ジョブに渡す入力 (既定: {})
  timeoutSeconds: 600 # 既定: 3600
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 } # 既定: リトライしない
  concurrency: { policy: skip, max: 1 } # allow (既定) / skip / queue
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *" # EventBridge Scheduler の cron (6 フィールド)
      timezone: Asia/Tokyo # 既定: UTC
    - name: every-15-minutes
      rate: 15 minutes
      enabled: false # 一時停止
    - name: every-minute
      rate: 1 minute
      enabled: false
      activation: { maxMinutes: 30 } # operator が最大 30 分だけ有効にできる
  notifications:
    - on: [failure, timeout] # failure / success / timeout / skipped / long_running
      destination: data-platform-alerts
    - on: [long_running]
      destination: data-platform-oncall
      longRunningAfterSeconds: 1800 # long_running のときは必須
  logs: { logGroup: /custom/log-group } # 任意。既定は /aws/lambda/<関数名>
  manualRun:
    overridable: [input, timeoutSeconds] # 手動実行で、その実行限り上書きを許す項目
```

ECS Fargate のジョブ:

```yaml
spec:
  runner: ecs
  target:
    clusterArn: arn:aws:ecs:${AWS_REGION}:${AWS_ACCOUNT_ID}:cluster/jobs
    taskDefinitionArn: arn:aws:ecs:${AWS_REGION}:${AWS_ACCOUNT_ID}:task-definition/etl:3
    containerName: main
    subnets: [subnet-0123456789abcdef0]
    securityGroups: [sg-0123456789abcdef0]
    assignPublicIp: false # 既定
```

スケジュールには `description`、`input`、`startAt`、`endAt` (ISO 8601) も書ける。

### スケジュールを一定時間だけ有効にする

`activation: { maxMinutes: <1〜1440> }` を書いたスケジュールは、コンソールか API (`POST /api/v1/jobs/{name}/schedules/{schedule}/activations` に `{"minutes": 30}`) から 1〜`maxMinutes` 分だけ有効にでき、時間が来ると自動で止まる。たとえば、毎分のスケジュールを普段は無効にしているデモ用ジョブを、QA の間の 30 分だけワンクリックで毎分動かせる。パイプラインのスケジュールにも書ける ([design.md](design.ja.md) §4)。

- アクティベーションできるのは無効なスケジュール (ここか環境ファイルで `enabled: false`) だけ。有効なスケジュールはそもそも動いているので拒否する。ある環境でだけ無効にする有効なスケジュールに `activation` を書くのは構わない。
- アクティベーションは定義を変えない。`enabled` は `false` のままで、`jojo diff` にも何も出ない。いつまで動かすかと誰が有効にしたかは、定義とは別に記録する。
- 期間中はスケジュールが有効なときと同じように動き、期限 (`endAt` の方が早ければ `endAt`) で止まる。実行は通常のスケジュール実行なので、`concurrency`、通知、履歴はいつもどおり。
- 期間中にもう一度アクティベーションすると、その時点から数え直す (延長にも短縮にも使える)。途中で止めることもできる (`POST .../activations/stop`)。どちらも `operator` ロール (または `execute` scope) が必要で、監査ログに残る。
- 設定を反映しても、スケジュールが `activation` を持ち無効のままである限り、期間中のアクティベーションは残る (スケジュールの他の項目が変わっても残る)。`activation` を消す、スケジュールを有効にする、スケジュール (やそのジョブ・パイプライン) を消す、のいずれかで終わる。`maxMinutes` を減らしても、期間中のアクティベーションは短くならない。

### ジョブの実行

ジョブが受け取るもの:
- **Lambda**: 次の event で同期的に呼ばれる。返した値 (JSON、64 KiB まで) が実行結果として記録される。例外を投げると失敗になる。

  ```json
  {
    "input": { "reportType": "daily" },
    "context": {
      "executionId": "8d6e…",
      "jobName": "daily-report",
      "trigger": "scheduled",
      "scheduledAt": "2026-10-24T00:00:00.000Z",
      "attempt": 1,
      "pipelineRunId": null,
      "nodeId": null
    }
  }
  ```

  `pipelineRunId` / `nodeId` は、パイプラインのノードとして実行されたときに入る。

- **ECS**: コンテナ `containerName` に環境変数で渡る: `JOB_INPUT` (JSON)、`JOB_EXECUTION_ID`、`JOB_NAME`、`JOB_TRIGGER`、`JOB_SCHEDULED_AT` (手動実行では空)、`JOB_ATTEMPT`、`JOB_PIPELINE_RUN_ID` / `JOB_PIPELINE_NODE_ID` (パイプラインのノードのときだけ)。終了コードが 0 なら成功。ログをコンソールで見るには、コンテナに `awslogs` ログドライバー (`awslogs-stream-prefix` 付き) を設定する。

実行のされ方:
- `input` は、ジョブの `input` にスケジュールの `input` を重ねる (トップレベルのキー単位)。手動実行で `input` を上書きすると、ジョブの `input` は使わず、上書きした内容がそのまま入力になる。
- `timeoutSeconds` は 1 回の試行ごとの上限。超えると `TIMED_OUT`。
- `retry`: 失敗 (タイムアウトを含む) すると、最大 `maxAttempts` 回やり直す。n 回目の失敗の後は `intervalSeconds × backoffRate^(n-1)` 秒待つ。
- `concurrency`: `skip` だと、実行中のものが `max` 件以上あるときは実行せず `SKIPPED` として記録する。`allow` は常に実行する。`queue` だと空くまで待ち (`PENDING`、20 秒ごとに確認)、待っているものの古い順に動く。`maxWaitSeconds` (既定 3600、60 以上) を過ぎても空かなければ `SKIPPED`。待っている時間は `timeoutSeconds` に数えない。

  ```yaml
  concurrency: { policy: queue, max: 1, maxWaitSeconds: 7200 }
  ```

### 通知

- `notifications` の各項目は、`on` のイベントが起きたら `destination` (NotificationDestination) の Slack チャンネルに送る。
  - `failure`: `FAILED`、`timeout`: `TIMED_OUT`、`success`: `SUCCEEDED`、`skipped`: `SKIPPED` (同時実行の制限や queue の待ち時間切れ)。止めた実行 (`ABORTED`) は送らない。
  - `long_running`: 実行が `longRunningAfterSeconds` を過ぎてもまだ動いていたら 1 回送る。判定は 10 分ごとなので、その分遅れる。
- ジョブの通知はそのジョブのすべての実行 (パイプラインのノードとして動いたものも) に、パイプラインの通知は run の結果に効く。
- メッセージには結果、エラーの要約、コンソールへのリンクが入る。
- 起動できるのはタグ `job-jockey:managed=true` の付いた Lambda / Task Definition だけ。ECS のタスクロール・実行ロールは IAM パス `/job-jockey/` の下に置く (`/job-jockey/system/` はこのシステム自身のロール用で、渡せない)。

### job-jockey 自身のジョブ

`job-jockey-retention` (古い実行履歴のアーカイブと削除、[design.md](design.ja.md) §2.8) は、ほかのジョブと同じく `config/jobs/` に置く。`jojo init` が次の内容で書き出すので、コミットする (すでにあれば何もしない)。

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: job-jockey-retention
  ownerTeam: job-jockey
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:job-jockey-${ENV}-retention
  timeoutSeconds: 900 # 関数のタイムアウト。残りは次の回に回る
  concurrency: { policy: skip, max: 1 }
  schedules:
    - name: daily
      cron: "0 3 * * ? *"
      timezone: Asia/Tokyo
```

- 時刻や通知などは、ほかのジョブと同じように書き換えてよい。名前を変えてもよい。
- `jojo diff` / `jojo apply` (config-plan / config-apply) は、その環境の retention 関数を動かすジョブがないとエラーにする。止めると実行履歴が DB に溜まり続けるためで、ファイルを消すことも、環境ファイルで `enabled: false` にすることもできない。一時的に止めるときは、スケジュールの `enabled: false` にする。

## Pipeline

```yaml
apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: nightly-sales
  ownerTeam: data-platform
spec:
  nodes:
    - id: ingest-pos
      job: ingest-pos
    - id: ingest-ec
      job: ingest-ec
    - id: aggregate
      job: aggregate-sales
      dependsOn: [ingest-pos, ingest-ec] # fan-in
      triggerRule: all_success # all_success (既定) / all_done / one_failed
      input: { mode: full } # このノードだけに渡す
    - id: alert
      job: notify-oncall
      dependsOn: [aggregate]
      triggerRule: one_failed # aggregate が失敗したときだけ動く
  timeoutSeconds: 7200 # run 全体の上限。既定: 86400
  concurrency: { policy: skip, max: 1 } # run 単位。allow (既定) / skip / queue
  manualRun:
    overridable: [input, timeoutSeconds]
  schedules:
    - name: nightly
      cron: "0 2 * * ? *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure]
      destination: data-platform-alerts
```

循環、存在しないジョブやノードへの参照はエラーになる。同じジョブを複数のノードで使ってよい。

### パイプラインの実行

- `dependsOn` のないノードから始まり、上流が終わるたびに `triggerRule` を満たした下流のノードが動く。各ノードはジョブ単体と同じように実行される (ジョブの `timeoutSeconds`、`retry`、`concurrency` が効く)。
- `triggerRule`:
  - `all_success` (既定): 上流がすべて成功したら動く。上流が 1 つでも失敗すると `UPSTREAM_FAILED` になり、その下流にも伝わる。
  - `all_done`: 上流がすべて終わったら、結果によらず動く。後始末に使う。
  - `one_failed`: 上流のどれかが失敗したらすぐ動く。失敗がないまま上流が終わると `SKIPPED`。
  - 失敗とみなすのは `FAILED` / `TIMED_OUT` / `ABORTED` / `UPSTREAM_FAILED`。ジョブの `concurrency` で飛ばされたノード (`SKIPPED`) は成功でも失敗でもなく、`all_success` の下流も `SKIPPED` になる。
- run の結果: 失敗したノードが 1 つでもあれば `FAILED`、なければ `SUCCEEDED`。`one_failed` のノードで後始末をしても `FAILED` のまま。
- ノードの `input` は、ジョブの `input` → ノードの `input` → run の入力 (スケジュールの `input`、手動実行の上書き) の順に重ねる。run の入力は全ノードに渡る。日付が必要なら、ジョブ側で `context.scheduledAt` (run の予定時刻) から求める。
- `timeoutSeconds` を過ぎた run は `TIMED_OUT` になり、実行中のノードは止められる。判定は reconciler が 10 分ごとに行うので、最大 10 分ほど遅れる。
- 停止すると、実行中のノードは止まり (`ABORTED`)、まだ動いていないノードは動かない。
- `queue` だと、空きがなければ run は `PENDING` で待ち、先の run が終わると古い順に始まる。
- 失敗・タイムアウト・停止した run は、コンソールか `POST /api/v1/pipeline-runs/{id}/retry` で「失敗したノードから再実行」できる。成功したノードはそのまま引き継ぎ、残りだけを動かす新しい run になる。定義と入力は元の run のものを使うが、ジョブの定義は最新なので、ジョブを直してから再実行できる。

## NotificationDestination

```yaml
apiVersion: job-jockey/v1
kind: NotificationDestination
metadata:
  name: data-platform-alerts
spec:
  slack:
    webhookSecret: job-jockey/slack/data-platform-alerts # Secrets Manager のシークレット名
    channelLabel: "#data-platform-alerts" # 表示用
```

Webhook の URL はリポジトリに置かない。シークレットは `job-jockey/` で始まる名前で、各環境に手で作る。

## Environment

```yaml
apiVersion: job-jockey/v1
kind: Environment
metadata:
  name: dev
spec:
  variables:
    AWS_REGION: ap-northeast-1 # jojo init の retention のジョブは AWS_REGION と AWS_ACCOUNT_ID を使う
    AWS_ACCOUNT_ID: "123456789012"
  jobs:
    daily-report:
      enabled: false # この環境には作らない
    ingest-pos:
      schedules:
        hourly: { enabled: false } # この環境ではスケジュールだけ止める
  pipelines:
    nightly-sales: { enabled: false }
```
