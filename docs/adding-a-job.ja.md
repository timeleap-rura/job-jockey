# ジョブの載せ方

[English](adding-a-job.md) | 日本語

> この文書は [英語版](adding-a-job.md) の翻訳です。内容が食い違う場合は英語版に従います。

自分のチームの Lambda / ECS Fargate のタスクを job-jockey で動かすまでの手順。各項目の細かい書き方は [config.md](config.ja.md) を参照。

```
1. ジョブを用意する (自分のチームでデプロイする)
2. 通知先を用意する (通知が要るときだけ)
3. config/ に YAML を書く
4. 手元で validate する
5. PR を出す (CI が環境ごとの diff をコメントする)
6. マージする (dev に反映される。stg / prd は deploy ワークフローで反映する)
7. コンソールで動作を確かめる
```

job-jockey はジョブ本体を作らない。Lambda / Task Definition は、各チームがいつもの方法でデプロイし、その ARN を `config/` に登録する。

## 1. ジョブを用意する

共通の条件:
- job-jockey と同じ AWS アカウント・リージョン (`terraform.tfvars` の `region`) に置く。環境ごとにアカウントが分かれているので、dev / stg / prd それぞれにデプロイする。
- タグ `job-jockey:managed=true` を付ける。付いていないものは登録できず、起動もできない。
- `retry` を使うなら、やり直しても困らないように作る (失敗やタイムアウトの後、同じ入力でもう一度呼ばれる)。

### Lambda

- 次の event で同期的に呼ばれる。`input` が設定ファイルの `input` (とスケジュール・手動実行の上書き) になる。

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
      "nodeId": null,
      "traceparent": "00-8d6e…-3f2a…-01"
    }
  }
  ```

- `context.traceparent` は、この試行の span の W3C traceparent。OpenTelemetry で計装するなら、これを親にすると job-jockey の実行からジョブ内部までが 1 本のトレースになる (任意。詳しくは design.md §2.11)。

- 返した値 (JSON、64 KiB まで) が実行結果として記録される。例外を投げると失敗になる。
- 関数のタイムアウトは、設定ファイルの `timeoutSeconds` 以上にする。関数の方が短いと、job-jockey のタイムアウト (`TIMED_OUT`) より先に関数がタイムアウトし、失敗 (`FAILED`) として記録される。Lambda の上限は 15 分なので、それより長いジョブは ECS にする。
- ログは `/aws/lambda/<関数名>` から読む。別のロググループに出しているときは、設定ファイルの `logs.logGroup` に書く。

### ECS Fargate

- Task Definition にタグ `job-jockey:managed=true` を付ける。クラスターにはタグは要らないが、存在している必要がある。
- タスクロールと実行ロールは、IAM パス `/job-jockey/` の下に作る (例: `arn:aws:iam::<account>:role/job-jockey/etl-task`)。それ以外のパスのロールは渡せない。`/job-jockey/system/` はこのシステム自身のロール用なので使えない。
  - Task Definition にロールの ARN ではなく名前だけを書くと、パス `/` のロールになり、条件を満たさない。
  - この条件は `jojo diff` で確かめるので、PR で分かる。
- 入力はコンテナ `containerName` の環境変数で渡る: `JOB_INPUT` (JSON)、`JOB_EXECUTION_ID`、`JOB_NAME`、`JOB_TRIGGER`、`JOB_SCHEDULED_AT` (手動実行では空)、`JOB_ATTEMPT`、`JOB_PIPELINE_RUN_ID` / `JOB_PIPELINE_NODE_ID` (パイプラインのノードのときだけ)、`TRACEPARENT` (この試行の span。Lambda の `context.traceparent` と同じ)。
- 終了コードが 0 なら成功、それ以外は失敗。
- コンソールでログを見るには、コンテナに `awslogs` ログドライバーを、`awslogs-group` と `awslogs-stream-prefix` を付けて設定する。
- タスクを置くサブネットとセキュリティグループは、設定ファイルの `target` に書く。イメージの pull などに必要な通信経路は、各チームで用意する。
- Task Definition の ARN にリビジョン (`:3`) を書くと、そのリビジョンに固定される。新しいリビジョンを使うには、設定ファイルの ARN も変える。

## 2. 通知先を用意する (任意)

失敗などを Slack に送るときだけ。既にある通知先 (`config/notifications/`) を使うなら飛ばしてよい。
1. Slack で Incoming Webhook を作る。
2. 各環境のアカウントの Secrets Manager に、Webhook の URL をそのまま値にしたシークレットを作る。名前は `job-jockey/slack/<通知先の名前>`。
3. `config/notifications/<通知先の名前>.yaml` を書く。

   ```yaml
   apiVersion: job-jockey/v1
   kind: NotificationDestination
   metadata:
     name: data-platform-alerts
   spec:
     slack:
       webhookSecret: job-jockey/slack/data-platform-alerts
       channelLabel: "#data-platform-alerts"
   ```

URL はリポジトリに書かない。

## 3. 設定を書く

`config/jobs/<ジョブ名>.yaml` を作る。ファイル名と `metadata.name` は同じにする (英小文字、数字、ハイフン)。最小限の例:

```yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
  description: 日次レポートを作る
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  timeoutSeconds: 600
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
  manualRun:
    overridable: [input]
```

- アカウント ID は `${AWS_ACCOUNT_ID}` と書く。環境ファイル (`config/envs/<env>.yaml`) の `variables` で環境ごとの値に置き換わる。
- `cron` は EventBridge Scheduler の形式 (6 フィールド。日と曜日のどちらか一方を `?` にする)。タイムゾーンを書かないと UTC になる。
- `manualRun.overridable` に書いた項目だけ、コンソールや API から手動実行するときに上書きできる。書かないと、手動実行は定義のままでしか動かせない。
- リトライ、同時実行の制御、ECS の書き方などは [config.md](config.ja.md) の「Job」節を参照。

特定の環境にまだ載せたくないときは、その環境のファイルで止める:

```yaml
# config/envs/prd.yaml
spec:
  jobs:
    daily-report:
      enabled: false # prd にはまだ作らない
```

スケジュールだけを止めることもできる (`jobs.<名前>.schedules.<スケジュール名>.enabled: false`)。

## 4. 手元で validate する

```sh
pnpm jojo validate
```

構文、名前とファイル名の一致、変数の置換、参照 (通知先やジョブの名前) を、全環境について確かめる。AWS には触れないので、認証情報は要らない。CI でも同じものが動く。

## 5. PR を出す

`config/` を変える PR では、CI が環境ごとに `jojo diff` を実行し、何が変わるかを PR にコメントする。`diff` は各環境のアカウントも確かめるので、ジョブをまだデプロイしていない環境があると、ここでエラーになる。

よくあるエラー:

| メッセージ                                                                        | 対処                                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `... does not exist`                                                              | その環境にジョブ (Lambda / Task Definition / クラスター) がまだない。デプロイするか、その環境では `enabled: false` にする |
| `... must have the tag job-jockey:managed=true`                                   | Lambda / Task Definition にタグを付ける                                                                                   |
| `must be in account ... and region ...`                                           | ARN のアカウントかリージョンが違う。アカウント ID は `${AWS_ACCOUNT_ID}` で書く                                           |
| `secret "..." does not exist`                                                     | その環境に通知先のシークレットを作る                                                                                      |
| `task role ... must be under the IAM path /job-jockey/` (`execution role` も同じ) | Task Definition のロールを `/job-jockey/` の下のものにする (ロールは作り直しになる。IAM のパスは後から変えられない)       |
| `... is one of job-jockey's own roles`                                            | `/job-jockey/system/` の下のロールは使えない。ジョブ用のロールを別に作る                                                  |
| `... must be a role of account ...`                                               | 別のアカウントのロールは使えない。その環境のアカウントにロールを作る                                                      |

## 6. マージする

- main にマージすると、dev に自動で反映される。
- stg / prd には、`deploy` ワークフローを手動で実行して反映する (承認が要る)。
- 反映の結果 (変わったリソースと項目) は、ワークフローのサマリーと、コンソールの監査ログ (`/audit`) から見られる。

## 7. 動作を確かめる

1. コンソールの `/jobs/<ジョブ名>` を開き、定義とスケジュールが出ていることを確かめる。
2. 手動実行フォームから 1 回動かす (`operator` ロールが要る)。
3. 実行の詳細 (`/executions/<id>`) で、状態、入力と出力、エラー、ログを見る。実行中はログが追従する。

スケジュールの実行は、次の予定時刻に始まる。

## ジョブを変える・止める・消す

どれも `config/` を変える PR で行う。コンソールや API からは変えられない。
- **定義を変える**: YAML を直す。次の実行から新しい定義が使われる (実行中のものは、始まったときの定義のまま動く)。
- **一時停止**: スケジュールに `enabled: false` を書く。緊急時も同じ。実行中のものを止めるのは、コンソールの停止ボタン。
- **消す**: YAML を消す。スケジュールは消え、ジョブは一覧から消えるが、実行履歴は残る。
- **名前を変える**: 古い名前のジョブを消して、新しい名前のジョブを作ることになる。それまでの実行履歴は古い名前のジョブに残る。
