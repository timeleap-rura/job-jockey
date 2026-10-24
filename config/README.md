# config

ジョブ、パイプライン、通知先の定義。PR でレビューし、main にマージすると dev に反映される。stg と prd には `deploy` ワークフローで反映する。コンソールや API からは定義を変えられない (docs/design.md §4)。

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
pnpm jobctl validate                  # 構文と参照の検証 (AWS には触れない)。CI で全環境について実行する
```

PR では CI が `jobctl diff` を環境ごとに実行し、差分を PR にコメントする。`diff` は AWS 側の確認もする:
- ジョブの Lambda / Task Definition が同じアカウント・リージョンにあり、タグ `job-scheduler:managed=true` が付いていること
- ECS のクラスターがあること
- 通知先のシークレットがあること

ローカルでは `pnpm dev:jobctl diff --config-dir config` のように、MiniStack に対して試せる (README の「ローカル開発環境」を参照)。

## Job

```yaml
apiVersion: job-scheduler/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
  description: 日次レポートを作る # 任意
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:ap-northeast-1:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  input: { reportType: daily } # ジョブに渡す入力 (既定: {})
  timeoutSeconds: 600 # 既定: 3600
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 } # 既定: リトライしない
  concurrency: { policy: skip, max: 1 } # allow (既定) / skip
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *" # EventBridge Scheduler の cron (6 フィールド)
      timezone: Asia/Tokyo # 既定: UTC
    - name: every-15-minutes
      rate: 15 minutes
      enabled: false # 一時停止
  notifications:
    - on: [failure, timeout] # failure / success / timeout / skipped / long_running
      destination: data-platform-alerts
  logs: { logGroup: /custom/log-group } # 任意。既定は /aws/lambda/<関数名>
  manualRun:
    overridable: [input, timeoutSeconds] # 手動実行で、その実行限り上書きを許す項目
```

ECS Fargate のジョブ:

```yaml
spec:
  runner: ecs
  target:
    clusterArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:cluster/jobs
    taskDefinitionArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:task-definition/etl:3
    containerName: main
    subnets: [subnet-0123456789abcdef0]
    securityGroups: [sg-0123456789abcdef0]
    assignPublicIp: false # 既定
```

スケジュールには `input`、`startAt`、`endAt` (ISO 8601) も書ける。

## Pipeline

```yaml
apiVersion: job-scheduler/v1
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
  timeoutSeconds: 7200 # 既定: 86400
  schedules:
    - name: nightly
      cron: "0 2 * * ? *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure]
      destination: data-platform-alerts
```

循環、存在しないジョブやノードへの参照はエラーになる。

## NotificationDestination

```yaml
apiVersion: job-scheduler/v1
kind: NotificationDestination
metadata:
  name: data-platform-alerts
spec:
  slack:
    webhookSecret: job-scheduler/slack/data-platform-alerts # Secrets Manager のシークレット名
    channelLabel: "#data-platform-alerts" # 表示用
```

Webhook の URL はリポジトリに置かない。シークレットは `job-scheduler/` で始まる名前で、各環境に手で作る。

## Environment

```yaml
apiVersion: job-scheduler/v1
kind: Environment
metadata:
  name: dev
spec:
  variables:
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
