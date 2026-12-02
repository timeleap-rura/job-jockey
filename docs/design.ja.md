# Job Jockey 設計ドキュメント (Draft)

[English](design.md) | 日本語

> この文書は [英語版](design.md) の翻訳です。内容が食い違う場合は英語版に従います。

組織内のエンジニア向けの AWS 上のジョブスケジューラー。管理コンソールと API から、ジョブ/パイプラインの参照、手動実行、実行履歴・ログの参照ができる。ジョブ・スケジュール・パイプラインの定義はこのリポジトリの設定ファイルで宣言的に管理する。

## 1. 決定事項

| 項目                        | 決定                                                                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| リージョン                  | 環境ごとに 1 つ。`region` で選ぶ (既定値は ap-northeast-1。[deployment.md](deployment.ja.md))。CloudFront の WAF と証明書は us-east-1 |
| ネットワーク                | CloudFront (WAF で許可した IP (オフィスや VPN の egress IP など) に制限) → `/*` は S3、`/api/*` は OAC 付き Lambda Function URL → API Lambda               |
| IdP                         | Google Workspace を Cognito User Pool に SAML フェデレーション                                                                      |
| API のプログラム利用        | あり。Cognito の client credentials (M2M)                                                                                           |
| CI                          | GitHub Actions。API を叩くジョブは VPN などを経由し、WAF で許可した egress IP から CloudFront にアクセスする                       |
| ジョブ登録                  | 各チームがデプロイした Lambda / ECS Task Definition の ARN を、このリポジトリの設定ファイルに登録する                               |
| コンソール / API からの変更 | 永続的な変更は不可 (読み取り専用)。手動実行時のワンショットの上書き (input など) だけ許可し、その上書きは定義に保存しない。設定で許可した無効なスケジュールは期限付きで有効にできるが、これも定義は変えない (§4) |
| アカウント                  | ジョブは同一 AWS アカウント内。環境ごと (dev / stg / prd) に AWS アカウントを分ける                                                 |
| 規模                        | まずは最小構成                                                                                                                      |
| 同時実行制御                | ジョブごとに設定                                                                                                                    |
| 依存関係                    | パイプライン (DAG) で定義する。fan-out と fan-in に対応                                                                             |
| 通知                        | Slack Incoming Webhook。宛先はジョブ / パイプラインごとに指定                                                                       |
| ログ                        | コンソールと API からジョブのログを参照できる                                                                                       |
| IaC                         | Terraform                                                                                                                           |
| API                         | TypeScript + Hono                                                                                                                   |
| DB                          | Aurora DSQL。node-postgres + IAM 認証で接続する (§2.8)                                                                              |
| ローカルでの AWS の再現     | ハイブリッド。AWS の呼び出しはポート (インターフェース) の背後に隠し、ローカルでは AWS 実装を MiniStack (MIT) に向けて動かす (§2.9) |

## 2. アーキテクチャ

```
[Browser / GitHub Actions(VPN)]       ─▶ CloudFront + WAF(IP制限) ─┬─ /*     ─▶ S3 (React SPA, OAC)
                                                                   └─ /api/* ─▶ Function URL (OAC) ───────────▶ API Lambda (Hono)
                                                                                                                │
 Cognito User Pool ◀─ SAML ─ Google Workspace                         JWT 検証 (aws-jwt-verify) ◀───────────────┤
   ├ App client (SPA, PKCE)                                                                                     ├─▶ Aurora DSQL (node-postgres + IAM 認証)
   └ App client (M2M, client credentials, scopes)                                                               ├─▶ Step Functions (StartExecution / StopExecution)
                                                                                                                ├─▶ CloudWatch Logs (ジョブログ取得)
                                                                                                                └─▶ EventBridge Scheduler (UpdateSchedule、スケジュールのアクティベーション)

GitHub Actions ─(OIDC/IAM)─▶ config-apply Lambda ─▶ DSQL / EventBridge Scheduler   (設定の反映。VPN 不要)

EventBridge Scheduler ─▶ Step Functions (Standard) "job-runner"       (ジョブ単体の実行)
                     └─▶ pipeline-starter Lambda                       (パイプラインの実行。ノードは job-runner で動く)

job-runner: Prepare ─▶ (Choice) ─┬─▶ lambda:invoke    ─┬─▶ FinishAttempt ─┬─▶ 成功
                                 └─▶ ecs:runTask.sync ─┘                   ├─▶ Wait ─▶ (Choice へ戻ってリトライ)
                                                                           └─▶ 失敗

Step Functions Execution Status Change ─▶ EventBridge Rule ─▶ orchestrator Lambda
                                                                 ├─▶ DSQL (確定ステータス)
                                                                 ├─▶ パイプラインの下流ノードの起動 (fan-in 評価)
                                                                 └─▶ SQS ─▶ notifier Lambda ─▶ Slack Incoming Webhook

reconciler Lambda (定期実行): DB と EventBridge Scheduler の差分を検出・修復、取りこぼしたイベントの補正
```

### 2.1 ネットワーク / 認証

- CloudFront は `/api/*` を API Lambda の Function URL (`AuthType=AWS_IAM`) に HTTPS で送る。Origin Access Control (OAC) がリクエストに SigV4 で署名し、Lambda の resource policy はこのディストリビューションからの呼び出し (`lambda:InvokeFunctionUrl`、Function URL 経由の `lambda:InvokeFunction`) だけを許可する。そのため Function URL を直接呼んでも 403 になり、入口は CloudFront (と WAF) だけになる。SPA と API が同一オリジンになるので CORS は不要。
- OAC は署名を `Authorization` ヘッダに入れ、呼び出し元の Bearer トークンを上書きする。そこで `/api/*` の viewer request の CloudFront Function (`infra/modules/frontend/api-request.js`) がトークンを `X-Forwarded-Authorization` に移し、API はそちらを読む。このヘッダを付けられるのはこの関数だけで、`Authorization` がないリクエストの `X-Forwarded-Authorization` は消す (トークンは API で検証するので、偽装されても権限は増えない)。
- CloudFront はボディのハッシュを計算できないので、`POST` のクライアントがボディの SHA-256 (hex) を `x-amz-content-sha256` で送る。ないか一致しなければ Function URL が 403 を返す。生成したクライアント (`packages/proto` の `createClient`) は自動で付ける。
- VPC は持たない。Lambda は VPC 外で動き、AWS API (Step Functions、Logs など) と Aurora DSQL の公開エンドポイントに直接出るので、NAT Gateway や VPC Endpoint も不要。以前は CloudFront VPC Origin → Internal ALB → Lambda だったが、ALB の固定費と VPC / Internet Gateway をなくすために Function URL + OAC にした。
- WAF: 許可する egress IP (オフィスや VPN など、デプロイする組織が tfvars の `allowed_cidrs` で指定する) の IP set で allow し、それ以外は block。マネージドルール (Common / KnownBadInputs) も付ける。
- 人の認証: Cognito Managed Login → Google Workspace SAML。SAML の group membership 属性を Pre Token Generation トリガーで `roles` claim に変換する。
  - ロール: `operator` (手動実行・停止・スケジュールのアクティベーション) / `viewer`。定義の変更は PR で行うので admin ロールは不要。
- 機械の認証: Cognito resource server を作り、scope (`read`, `execute`) を持つ M2M クライアントを Terraform で払い出す。トークンは期限まで呼び出し側でキャッシュする (Cognito M2M はトークン発行ごとに課金されるため)。
- API Lambda は Hono のミドルウェアで JWT を検証し、ユーザーの `roles` / クライアントの `scope` で認可する。

### 2.2 GitHub Actions からのアクセス

- **設定の反映 (apply)**: VPN を使わず、OIDC で AssumeRole した IAM ロールで `config-apply` Lambda を直接 Invoke する。CloudFront を通らないので WAF の影響を受けず、M2M のトークンも要らない。
- **API を叩くワークフロー** (他リポジトリからの手動実行など): WAF で許可した egress IP から CloudFront にアクセスする必要がある。たとえば WireGuard で VPN に参加し、VPN の egress IP を使う。
  - WireGuard を使う場合、peer は公開鍵で識別される。同じ鍵を並行実行するジョブで共有すると、endpoint が奪い合いになって通信が不安定になるので、次のどちらかで回避する。
    - (a) `concurrency` group で、同じ peer を使うジョブを直列化する
    - (b) peer を複数用意し、matrix などで割り当てる
  - 秘密鍵は GitHub Environments の secret に置き、protection rule をかける。
  - 将来的には ephemeral な鍵を発行できる仕組み (Tailscale など) も検討の余地がある。
- Terraform の plan / apply は AWS API を叩くだけなので VPN は不要。DB マイグレーションも `migrate` Lambda が IAM 認証で DSQL につないで行うので不要 (§2.8)。

### 2.3 ジョブの実行 (Step Functions)

- ステートマシンは汎用の `job-runner` を 1 本 (Standard Workflow) にする。ジョブごとには作らない。定義は `infra/modules/runner/job-runner.asl.json`。
- 入力: スケジュールからは `{ trigger: "scheduled", jobId, scheduleId, scheduledAt }`。手動実行 (とパイプラインのノード) は先に `executions` を `PENDING` で作り、`{ trigger: "manual" | "pipeline", executionId }` を渡す。実行名は execution の id にする (同名の実行は 90 日間作れないので二重起動を防げる。起動した側が直後に落ちても reconciler が ARN を割り出せる)。
- `Prepare` (Lambda `runner-steps`): ジョブ定義を DB から解決し、スケジュールの `input` を重ねるか手動実行の上書きで置き換え、同時実行ポリシーを評価し (§2.4)、`executions` を `RUNNING` (または `SKIPPED`) にする。実際に使った定義は `job_snapshot` に保存する。Step Functions がこのステップをリトライしても結果は変わらない (同じ実行 ARN の execution があればそれを返す)。
- `Run`: runner に応じて `lambda:invoke` または `ecs:runTask.sync`。タイムアウトは定義の値を `TimeoutSecondsPath` で使う。
  - Lambda には `{ input, context: { executionId, jobName, trigger, scheduledAt, attempt, pipelineRunId, nodeId, traceparent } }` を渡す (`pipelineRunId`・`nodeId` はパイプラインのノードのときだけ値が入る。`traceparent` は §2.11)。
  - ECS には環境変数 (`JOB_INPUT`、`TRACEPARENT` など) で渡し、タスクの `group` を `job-jockey:<execution id>` にする (実行中のタスクをログ取得のために探せるように)。Step Functions の ECS 連携は `startedBy` を受け付けないので、`group` を使う。終了コードが 0 以外なら失敗にする。
- `FinishAttempt` (Lambda `runner-steps`): 試行の結果 (成功時の出力、失敗時のエラー、ログを探すための Lambda RequestId / ECS task ARN) を `executions.attempts` に記録し、成功・リトライ・失敗を決める。リトライの回数と間隔はジョブごとに違うので、ステートマシンの `Retry` ではなくここで決め、`Wait` で待って `Run` に戻る。
- 確定ステータス: 成功・失敗・タイムアウトは `FinishAttempt` が記録する。停止 (`ABORTED`)、ステートマシン自体のタイムアウト、ステップの外での失敗 (`Prepare` が失敗したなど) は、**Execution Status Change イベント**を受ける orchestrator が記録する。どちらも確定済みの execution は上書きしない。イベントの取りこぼしは reconciler が `DescribeExecution` で補正する。
- 停止: API が `StopExecution` を呼び、その場で結果を記録する (イベントを待たない)。誰が止めたかを `error.cause` に残す。
- 権限の境界: Step Functions のロールが起動できるのは、タグ `job-jockey:managed=true` を持つ Lambda / Task Definition だけにする。`iam:PassRole` はパス `/job-jockey/` 配下のロールに限り、このシステム自身のロール (`/job-jockey/system/`) は明示的に拒否する。plan / apply 時にも同じ検証 (タグと、Task Definition のタスクロール・実行ロールのパス) をする。

### 2.4 同時実行制御 (ジョブごと)

```yaml
concurrency:
  policy: allow | skip | queue
  max: 1
  maxWaitSeconds: 3600 # queue だけ。既定 3600
```

- `Prepare` で `SELECT ... FOR UPDATE` (ジョブ行ロック) を取り、実行中 (`RUNNING`) の件数を数える。同時に始まった実行どうしも互いを数えられる。
- `allow`: 常に実行する (`max` は見ない)。
- `skip`: 実行中が `max` 件以上なら、実行を `SKIPPED` として記録し、正常終了する。
- `queue`: 空きがなければ、execution を `PENDING` のまま `queued_at` を記録し、`Queued` (Wait、20 秒) を経て `Prepare` に戻る。`Prepare` は毎回 `$$.Execution.Input` を読むので、何度戻っても同じ入力で判定できる。
  - 空きは、待っている時間が長いものから順に渡す (自分より前の `queued_at` を持つ待ちの数 + 実行中の数 < `max` のときだけ実行する)。
  - `maxWaitSeconds` を過ぎても空かなければ `SKIPPED` (`QueueTimeout`)。待っている間はジョブの `timeoutSeconds` に数えない。
- パイプラインにも同じ設定を持たせる (パイプライン run 単位。pipeline-starter / API が `pipelines` 行をロックして、実行中の run を数える)。ノードの実行には、それぞれのジョブの設定も効く (ジョブの `skip` で飛ばされたノードは `SKIPPED`)。
  - パイプラインの `queue`: 空きがなければ run を `PENDING` (`started_at` なし) で記録する。run が終わる (成功・失敗・停止・タイムアウト) たびに、同じ `pipelines` 行のロックの下で、古いものから空きの数だけ `RUNNING` にしてノードを起動する。`maxWaitSeconds` を過ぎた run は `SKIPPED` にする。取りこぼしは reconciler が拾う。待っている run は停止できる。

### 2.5 パイプライン (依存関係, fan-out / fan-in)

依存関係はパイプライン (DAG) として定義する。ジョブ単体の定義には依存を書かない。

```yaml
apiVersion: job-jockey/v1
kind: Pipeline
metadata:
  name: nightly-sales
spec:
  schedules:
    - name: nightly
      cron: "0 2 * * ? *"
      timezone: Asia/Tokyo
  concurrency: { policy: skip, max: 1 }
  timeoutSeconds: 7200
  nodes:
    - id: ingest-pos
      job: ingest-pos
    - id: ingest-ec
      job: ingest-ec
    - id: aggregate
      job: aggregate-sales
      dependsOn: [ingest-pos, ingest-ec] # fan-in
      triggerRule: all_success # all_success (default) | all_done | one_failed
      input: { mode: full }
    - id: report
      job: daily-report
      dependsOn: [aggregate]
    - id: alert-on-failure
      job: notify-oncall
      dependsOn: [aggregate]
      triggerRule: one_failed
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
```

**実行モデル: DB 上の状態機械 + イベント駆動**

任意の DAG は Step Functions の Parallel / Map にきれいに対応しないため、ノードごとの状態は DB で管理する。各ノードの実行は `job-runner` に任せる (`packages/core/src/pipelines/`)。
1. **開始**: スケジュールからは EventBridge Scheduler が `pipeline-starter` Lambda を `{ trigger: "scheduled", pipelineId, scheduleId, scheduledAt }` で起動する。手動実行は API が同じ処理を行う。`pipelines` 行をロックして同時実行ポリシーを評価し、`pipeline_runs` を 1 行 (`RUNNING`、または `SKIPPED`) と、全ノードを `pipeline_run_nodes` に `PENDING` で作る。実際に使った定義 (ノードとジョブの id、run の入力、タイムアウト) は `pipeline_snapshot` に保存する。
   - Scheduler は少なくとも 1 回届ける (重複がありうる) ので、`(schedule_id, scheduled_at)` に一意制約を置き、2 回目は最初の run を返す。
2. **前進 (advance)**: `pipeline_runs` の行を `SELECT ... FOR UPDATE` でロックし、1 トランザクションで次を行う。ロックするのは、複数の上流が同時に完了したときに下流を二重起動しないため。
   - ノードの状態を execution の状態に合わせる。
   - `PENDING` のノードのうち、上流の状態で決まるものを決める。起動するノードには execution を `PENDING` で作り、ノードを `RUNNING` にする。起動できないことが確定したノードは `UPSTREAM_FAILED` / `SKIPPED` にする (推移的に伝播させる)。
   - 全ノードが終端状態になったら、run のステータスを確定させる。
   - コミット後に、作った execution の job-runner を起動する (実行名 = execution の id)。起動前に `DescribeExecution` で確認するので、同じノードを 2 回起動しない。起動に失敗した execution は `PENDING` のまま残り、次の前進で起動される。
3. **イベント**: ノードの job-runner 実行が終わると、orchestrator が Execution Status Change イベントを受け、確定ステータスを記録してから、その run を前進させる。orchestrator が失敗すると EventBridge が再実行する (前進は何度実行しても結果が同じ)。
4. **停止 / タイムアウト**: run を `ABORTED` / `TIMED_OUT` にし、`PENDING` のノードを `ABORTED` にしてから、実行中のノードを `StopExecution` で止める。確定した run は前進しても何も起動しない。
5. **reconciler**: 10 分ごとに、`timeoutSeconds` を過ぎた run をタイムアウトさせ、5 分以上更新のない `RUNNING` の run を前進させる (イベントの取りこぼし、起動に失敗したノード、reconciler 自身が確定させたノードの execution に対応する)。そのため、run のタイムアウトは最大で 10 分ほど遅れて効く。

`triggerRule` (上流の状態による判定):

| `triggerRule`        | 起動する                        | 起動しないことが確定する                                                                             |
| -------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `all_success` (既定) | 全上流が `SUCCEEDED`            | 上流が 1 つでも失敗したら、他を待たずに `UPSTREAM_FAILED`。失敗はないが `SKIPPED` を含めば `SKIPPED` |
| `all_done`           | 全上流が終端状態                | なし                                                                                                 |
| `one_failed`         | 上流が 1 つでも失敗したら即座に | 全上流が終端状態で、失敗がなければ `SKIPPED`                                                         |
- 「失敗」は `FAILED` / `TIMED_OUT` / `ABORTED` / `UPSTREAM_FAILED`。`SKIPPED` は成功でも失敗でもない。
- run のステータス: 全ノードが終わった時点で、失敗したノードが 1 つでもあれば `FAILED` (`error.cause` に失敗したノード)、なければ `SUCCEEDED`。`one_failed` のノードで後始末をしても、run は `FAILED` になる。停止は `ABORTED`、タイムアウトは `TIMED_OUT`、同時実行ポリシーで飛ばされたら `SKIPPED`。
- ノードの入力: ジョブの `input` → ノードの `input` → run の入力 (スケジュールの `input`、手動実行の `override.input`) の順に浅くマージする。run の入力は全ノードに渡る。日付などはジョブ側で `context.scheduledAt` (run の予定時刻) から求める (テンプレート展開はしない)。
- apply 時に、循環の検出、存在しないジョブやノードの参照、未知の `triggerRule` を検証する。
- **失敗したノードからの再実行** (`POST /pipeline-runs/{id}/retry`): 失敗・タイムアウト・停止した run を元に、新しい run を作る (`retry_of` に元の run)。定義と入力は元の run のスナップショットを使い、元の run で `SUCCEEDED` だったノードは、その execution を引き継いで `SUCCEEDED` にする。それ以外のノード (`SKIPPED` を含む) は判定し直す。同時実行ポリシーは通常の run と同じく効く。ジョブ自体の定義は実行時の最新を使うので、ジョブを直してから再実行できる。

### 2.6 ログ

- Lambda: 関数のロググループ (定義で上書き可、デフォルト `/aws/lambda/<name>`) を `FilterLogEvents` で読む。全試行の RequestId が分かっていれば (AWS で成功した試行) RequestId で絞り込み、そうでなければ (失敗した試行、実行中、MiniStack) 実行の開始〜終了の時間帯で絞り込む。後者では、同じ関数の別の呼び出しのログも混ざりうる。JSON ログ形式を推奨する。
- ECS: Task Definition の `logConfiguration` (awslogs) から、ロググループと stream (`<prefix>/<container>/<taskId>`) を確定させる。タスクは試行の記録 (終了後) と、実行中はタスク定義のファミリーで `ListTasks` したうえで `DescribeTasks` の `group` が `job-jockey:<execution id>` のもの、から求める (`ListTasks` は group で絞り込めないため)。
- API: `GET /api/v1/executions/{id}/logs?nextToken=&since=` で先頭から前向きにページング。`nextToken` は最初のページの条件を持ち、その execution のロググループ・stream・時間帯の内側に限って受け付ける (クライアントが細工して他のログを読めないように)。
- `?tail=true` で末尾の 50 件、続けて `?olderToken=` でそれより前の 200 件ずつを後ろ向きに読む。CloudWatch Logs は前向きにしか読めないので、カーソルの直前で数ページに収まり十分な件数がある時間帯を探す (直前 1 分から始め、少なければ広げ、多すぎれば狭める)。見つからないほど密な区間は、ページを読み進めつつ末尾の件数だけを残す。`olderToken` は時刻 (と同じミリ秒で読み済みの件数) だけを持ち、時間帯はサーバ側で求め直すので、execution の外は読めない。
- コンソールは末尾を表示し、古い方は「Load older」で読む。実行中は `since` でポーリングして追従表示する。保持するのは新しい方から 5,000 件までで、超えた分は古い方から捨てる (長時間動くジョブでもブラウザのメモリが増え続けないように)。

### 2.7 通知

- Incoming Webhook の URL は 1 チャンネルに紐づく。設定ファイルでは、宛先を名前付きの `NotificationDestination` として定義し、ジョブ / パイプラインからは名前で参照する。
- Webhook の URL はリポジトリに置かない。Secrets Manager (`job-jockey/slack/<destination>`) に格納し、設定ファイルにはシークレット名だけを書く。値の投入は手動か別途の運用手順で行う。
- 通知イベントは `failure` (`FAILED`) / `success` (`SUCCEEDED`) / `timeout` (`TIMED_OUT`) / `skipped` (`SKIPPED`) / `long_running`。`ABORTED` (人が止めた、または run の停止・タイムアウトに巻き込まれた) は通知しない。
  - ジョブの通知設定は、そのジョブの execution すべて (パイプラインのノードを含む) に効く。パイプラインの設定は run の結果に効く。
  - `long_running` は宛先ごとに `longRunningAfterSeconds` を持ち、実行中の execution / run が `started_at` からその時間を過ぎたら 1 回送る。判定は reconciler (10 分ごと) なので、その分遅れる。
- 経路: 生産者 → SQS → notifier Lambda → Slack。リトライと DLQ は SQS で持つ (5 回で DLQ。notifier は失敗したメッセージだけを返す `ReportBatchItemFailures`)。notifier は VPC 外で動かす。
- **生産者**: 個々のイベントではなく、DB を掃除する (`packages/core/src/notifications`)。終了した (`finished_at` がある) のに `notified_at` が空の execution / run を、条件付き UPDATE で `notified_at` を立てて確保してから、メッセージを SQS に送る。送れなければ確保を戻す。
  - orchestrator がイベントのたびに、reconciler が 10 分ごとに掃除する。これで、job-runner・停止・reconciler・queue のタイムアウトなど、どの経路で終わっても同じコードで 1 回だけ通知される (API だけで終わったもの、たとえば手動の停止で飛ばされた queue の run は、次の掃除まで遅れる)。
  - `long_running` は `long_running_notified` (送ったしきい値の配列) を同じく条件付きで更新して確保する。
  - 通知の仕組みを入れる前に終わっていた行は、マイグレーションで通知済みにする (デプロイ直後に過去分を送らない)。
- メッセージ: `:x: Job *daily-report* FAILED after 3m` のような 1 行目、エラーの要約 (引用)、コンソールへのリンク (`CONSOLE_URL`)。
- ローカル: `local-stack` が `/__dev/slack` で Webhook の代わりに受けてログに出す。MiniStack の中の notifier は `host.docker.internal` 経由で届く (compose.yaml の `extra_hosts`)。

```yaml
apiVersion: job-jockey/v1
kind: NotificationDestination
metadata:
  name: data-platform-alerts
spec:
  slack:
    webhookSecret: job-jockey/slack/data-platform-alerts # 値は Secrets Manager
    channelLabel: "#data-platform-alerts" # 表示用
```

### 2.8 DB

- Aurora DSQL (PostgreSQL 16 互換のサーバーレス DB、`infra/modules/database`)。課金は使った分 (DPU) とストレージだけで、容量の設定も停止・再開もない。
- アクセスは node-postgres + Drizzle ORM (`packages/core/src/db/client.ts`)。パスワードの代わりに IAM 認証トークン (`@aws-sdk/dsql-signer`、DB ロール `admin`、IAM の `dsql:DbConnectAdmin`) を使い、公開エンドポイントに TLS でつなぐ。Lambda は VPC の外のままでよい。DSQL は接続を 1 時間で切るので、50 分で張り替える。
- 同時実行制御は楽観的 (OCC)。競合した側のトランザクションは commit 時に 40001 で失敗するので、`createDb` がトランザクションごと (トランザクションの外の文は文ごと) 最大 8 回までやり直す。そのため、トランザクションのコールバックには DB 以外の副作用 (span の記録、AWS の呼び出し) を書かない。
  - DSQL は `SELECT ... FOR UPDATE` を書き込みとして扱う。ジョブ行・パイプライン行・`locks` 行による直列化 (§2.4、config-apply) は、後から commit した側が失敗してやり直すことで効く。ローカルの PostgreSQL (read committed) では、行ロックで待たせて同じことをする。repeatable read にすると、ロックを待った後も古いスナップショットのまま進んでしまうので使わない。
- DSQL にないものは使わない。enum 型は CHECK 付きの text に、`uuidv7()` はアプリで作る id (`db/uuid.ts`) に、advisory lock は `locks` テーブルの行の FOR UPDATE に置き換える。`SKIP LOCKED` とシーケンスも使わない。1 トランザクションで変更できるのは 3,000 行までなので、一括の削除はそれ以下に分ける。
- マイグレーションは drizzle-kit で生成し、CI から Invoke する `migrate` Lambda が独自のマイグレーター (`packages/core/src/db/migrate.ts`) で当てる。
  - DSQL は DDL を 1 文ずつ別のトランザクションで実行し、DDL と DML を混ぜられない。そこで 1 文ずつ当てて、どこまで当てたかを `job_jockey_migrations` に記録する。途中で失敗しても、続きから再開できる。
  - DSQL 向けには、インデックスを `CREATE INDEX ASYNC IF NOT EXISTS` にして作り終わるまで待ち (`CALL sys.wait_for_job`。記録する前に失敗した試行で作られていれば、有効かを確かめて先に進む)、既存のテーブルへの外部キーは `NOT VALID` で足す。
  - DSQL が対応していない構文は、ユニットテストですべてのマイグレーションについて検出する。
- **保持期間**: `retention` Lambda が次を行う (`packages/core/src/retention`、`infra/modules/retention`)。job-jockey 自身のジョブ `job-jockey-retention` として毎日 03:00 JST に動く。関数にはタグ `job-jockey:managed=true` を付け、EventBridge のルールは持たない。実行の履歴・手動実行はほかのジョブと同じようにコンソールで扱える。
  - 定義はほかのジョブと同じく運用リポジトリの `config/` に置く。動いているものはすべて `config/` にある状態を保つため、暗黙に足すことはしない。`jojo init` がファイルを書き出し (`packages/core/src/config/system.ts`)、運用リポジトリにコミットする。
  - 載せ忘れると実行履歴が溜まり続けるので、config-apply / config-plan は retention 関数 (Terraform が `RETENTION_FUNCTION_ARN` で渡す) を動かすジョブがない config をエラーにする。名前は問わない。`jojo validate` は AWS に触れず関数を知らないので、この検査はしない (PR の `jojo diff` で分かる)。
  - reconciler は job-jockey 自身から起動しない。スケジューラや job-runner が壊れたときに直す役なので、それらに頼ると一緒に止まる (EventBridge のルールのまま)。
  - `idempotency_keys` のうち 7 日 (`IDEMPOTENCY_KEY_RETENTION_DAYS`) より前のものを消す。キーが意味を持つのは同じリクエストの再送の間だけなので、書き出さない。完了しなかったリクエストのキー (`pending`) も同じく消える。
  - 終了してから 180 日 (`EXECUTION_RETENTION_DAYS`、stack の `execution_retention_days`) を過ぎた execution と pipeline run を、アーカイブ用のバケットに書き出してから消す。パイプラインのノードの execution は run と一緒に扱う。
  - 再実行 (`retry_of`) は、成功したノードの execution を前の run から引き継ぐので、元の run と、そこから再実行された run (再帰的に) をひとまとまりにする。まとまりの run とその execution がすべて期限より前に終わったときだけ消す。
  - 書き出し先は `<テーブル>/<yyyy>/<mm>/<dd>/<先頭の行の id>.jsonl.gz` (日付は先頭の行の `created_at`)。1 行が 1 レコードの gzip した JSON Lines で、列名は Drizzle のプロパティ名 (camelCase)。書き出した後に消せなかったときは、次の回に同じ行を同じキーへ書き直す。Athena などで読むときは `id` で重複を除く。
  - バケットは非公開。30 日後に Glacier Instant Retrieval に移す。既定では消さない (stack の `archive_expiration_days` で期限を付けられる)。
  - 消えた execution / run は、API が 404 ではなく 410 を返し、コンソールは「Archived」と表示する。API も保持期間 (`EXECUTION_RETENTION_DAYS`) を受け取り、DB にない id のうち、UUIDv7 に入っている作成時刻が保持期間より前のものをアーカイブ済みとみなす (作成より前に終わることはないので、期限より後に作られたものは消えていない)。存在しなかった id でも、その時刻が古ければアーカイブ済みと答える。監査ログの `resource_id` はそのまま残る。
  - execution は 1 行が大きくなりうるので 10 行ずつ読む。DSQL の 3,000 行の上限に収めるため、Idempotency-Key は 1,000 件ずつ、run のまとまりは行数が収まる数ずつ消す (1 つのまとまりだけで超えるときはエラーにする。分けて消すと、半分だけアーカイブされた状態になるため)。Lambda のタイムアウト (15 分) の 1 分前になったら新しいまとまりを始めずに終わり、残りは次の回に回す。
  - ローカルでは定期実行せず、`pnpm dev:retention` で同じ処理を動かす (MiniStack のバケット `job-jockey-local-archive`)。

### 2.9 ローカル開発環境

AWS アカウントなしで開発できることを必須とする。`pnpm dev` で次をまとめて起動する。

| 役割       | ローカル                                                                                           | AWS                               |
| ---------- | -------------------------------------------------------------------------------------------------- | --------------------------------- |
| コンソール | Vite (HMR)                                                                                         | S3 + CloudFront                   |
| API        | `packages/local-stack` (Node.js、`--watch` で自動再起動)                                           | Function URL → Lambda             |
| 認証       | モック OIDC。Cognito のアクセストークンと同じ形の claim を発行し、ユーザーとロールを切り替えられる | Cognito + Google SAML             |
| DB         | Docker Compose の PostgreSQL 16 (node-postgres)                                                    | Aurora DSQL (node-postgres + IAM) |
| AWS        | Docker Compose の MiniStack。`infra/envs/local` を Terraform で apply する (下記)                  | 各サービス                        |
| 設定       | `packages/local-stack/config` のサンプル設定を `jojo --local` で反映する                           | `config/` を config-apply で反映  |
- DB ドライバーは `DATABASE_URL` の有無で切り替える (`packages/core/src/db/client.ts`)。アプリのコードは共通の `Db` 型だけに依存させる。
- `infra/envs/local` は、本番と同じ `scheduler` モジュール (Scheduler グループ、ロール、DLQ) と `runner` モジュール (job-runner ステートマシン、`runner-steps`・`orchestrator`・`pipeline-starter` の Lambda、イベントルール)、`notifications` モジュール (キュー、DLQ、notifier) に、サンプルのジョブ用 Lambda とシークレットを加えたもの。Lambda のバンドルは `pnpm dev` が先にビルドする。config-apply などの Lambda はデプロイせず、`jojo --local` が同じコード (`packages/core` の config サービス) をプロセス内で動かす。
- ローカルの API (local-stack) は、AWS アダプターを MiniStack に向けて手動実行・停止・ログ取得を行う。サンプル設定のジョブ `extract` は 5 分ごとにスケジュールで実行される。パイプライン `sample-etl` (2 つの `extract` が `load` に fan-in) は手動実行できる。
- e2e (`e2e/`) も同じ local-stack を使う。CI では、ブラウザ e2e を開発環境 (`pnpm dev`) に対しても実行し、開発環境が壊れていないことを担保する。

#### AWS サービスの再現 (マイルストーン2以降): ハイブリッド戦略

EventBridge Scheduler / Step Functions / CloudWatch Logs / SQS / Secrets Manager / Lambda / ECS への依存は、次の 2 層で扱う。
1. **ポート (抽象化)**: ドメインロジック (`packages/core`) は AWS SDK に直接依存せず、ポートとなるインターフェースだけに依存する。
   - `ScheduleRegistry`: スケジュールの作成・更新・削除・一覧 (EventBridge Scheduler)
   - `WorkflowEngine`: 実行の開始・停止・状態取得 (Step Functions)
   - `LogStore`: ジョブのログの取得 (CloudWatch Logs)
   - `EventQueue`: 通知イベントの送信 (SQS)
   - `SecretStore`: Webhook URL などの取得 (Secrets Manager)
   - `ResourceInspector`: 設定ファイルの ARN の存在とタグの確認 (Lambda / ECS)
2. **アダプター**: ポートごとに AWS SDK を使う実装を 1 つだけ持つ (`aws` アダプター)。ローカルでも同じ実装を使い、`AWS_ENDPOINT_URL` で [MiniStack](https://github.com/ministackorg/ministack) に向ける。ローカル専用の実装は持たない。

これにより:
- **ユニットテスト** はポートのインメモリ実装 (`packages/core` の testing 用エクスポート) で書く。AWS SDK のモックは使わない。
- **アダプターのテスト** は testcontainers で MiniStack を立てて、実際の API を叩く (e2e の integration)。
- **ローカル開発** (`pnpm dev`) では、MiniStack 上の Scheduler が実際に Step Functions を起動し、ジョブ (Lambda) が動くところまで通しで確認できる。MiniStack 上のリソース (ステートマシン、Scheduler グループ、キューなど) は、本番と同じ Terraform モジュールを MiniStack に apply して作る。ステートマシンの定義がずれないようにするため。
- **クラウドの移行** が必要になった場合は、アダプターを差し替えればよい。

エミュレーターを使わないもの:
- 認証: 引き続きモック OIDC を使う (Google SAML はどのエミュレーターでも再現できないため)。
- DB: PostgreSQL 16 (DSQL の互換バージョン) を使う。DSQL のエミュレーターはないので、DSQL との違い (OCC、非同期のインデックス、使えない構文) は、マイグレーターとユニットテストで吸収・検出する (§2.8)。

エミュレーターの選定: LocalStack は 2026.03 以降 auth token が必須になり、無料プランは非商用に限られるため採用しない。無料の代替のうち MiniStack を採用する (MIT、利用者が最も多い、Node.js の Lambda を Docker なしで実行できる)。

MiniStack 1.5.32 で確認した結果 (2026-10-24):

| 項目                                                                                             | 結果                                 |
| ------------------------------------------------------------------------------------------------ | ------------------------------------ |
| Scheduler の `rate` / `at()` が発火して Step Functions を起動する (入力も渡る、実行後に自動削除) | 動く                                 |
| Scheduler の cron + タイムゾーン、無効化、一覧、削除                                             | 動く                                 |
| Step Functions → `lambda:invoke` (Node.js 24 の実コード)                                         | 動く                                 |
| 実行の停止 (ABORTED)、Task の `TimeoutSeconds`、Catch                                            | 動く                                 |
| Execution Status Change イベントが EventBridge のルール経由で届く                                | 動く (RUNNING / SUCCEEDED / ABORTED) |
| Lambda のログが CloudWatch Logs に出る、SQS、Secrets Manager                                     | 動く                                 |
| Terraform (AWS provider 6.x) で apply でき、再 plan で差分が出ない                               | 動く                                 |
| MiniStack 上の Lambda から Docker Compose の PostgreSQL に接続する                               | 動く                                 |
| ステータス変更イベント → EventBridge ルール → Lambda (orchestrator)                              | 動く (FAILED も届く)                 |
| SQS → Lambda (イベントソースマッピング、notifier)                                                | 動く                                 |
| MiniStack 上の Lambda から、ホストのサーバーへ (`host.docker.internal`、`extra_hosts` が必要)    | 動く                                 |
| MiniStack 上の Lambda (orchestrator) から Step Functions を起動する (パイプラインの下流ノード)   | 動く                                 |
| Scheduler の `rate` が Lambda (pipeline-starter) を起動する                                      | 動く                                 |
| `ecs:runTask.sync`                                                                               | 未検証 (下記)                        |

AWS との差と、その対処:
1. **Lambda のエラー名**: 関数が投げたエラーは、名前によらず `Runtime.HandlerError` になる (AWS では関数が付けた名前になる)。job-runner の Retry / Catch はエラー名に依存させず、`States.ALL` / `States.Timeout` / `States.TaskFailed` だけを使う。
2. **タイムアウト**: ステートマシン全体の `TimeoutSeconds`、Task の `TimeoutSecondsPath` (と JSONata での指定) が効かない。効くのは Task に固定値で書いた `TimeoutSeconds` だけ。ジョブのタイムアウトはジョブごとに違うので `Run` ステートの `TimeoutSecondsPath` で実現し、ローカルでは効かない前提にする (タイムアウト時の記録はユニットテストでカバーする)。
3. **`lambda:invoke` の出力に `SdkResponseMetadata.RequestId` がない**: ログ取得は RequestId での絞り込みを基本にし、RequestId がない場合は実行の開始〜終了時刻での絞り込みにフォールバックする。
4. **Lambda のログ形式**: JSON 形式を指定してもプレーンテキストで出る。ログの読み取りは両方の形式に対応させる。
5. **ECS**: MiniStack は Docker ソケット経由で本物のコンテナを起動するが、ソケットをマウントするとエミュレーターにホストの Docker の操作権限を渡すことになる。そのため既定ではマウントせず、ローカルでは ECS ジョブは実行しない (設定の反映と表示だけを試す手順は README の「ECS のジョブを載せる」)。ECS の経路は、ユニットテスト (ポートのインメモリ実装) と、デプロイ後の実環境での確認でカバーする。
6. **Map ステート** (未検証): 外部の比較記事で、並列実行が不安定と報告されている。パイプラインの状態は DB で持つので Map は使わない。
7. **Scheduler のコンテキスト属性**: 入力の `<aws.scheduler.scheduled-time>` が置き換わらない。`Prepare` は、予定時刻が日時として読めなければワークフローの開始時刻 (`$$.Execution.StartTime`) を使う。pipeline-starter は受け取った時刻を使う (このとき重複配信の検出は効かない)。
8. **停止の理由**: `StopExecution` の `cause` が `DescribeExecution` とステータス変更イベントに出ない。誰が止めたかは API が自分で記録する。
9. **ログのフィルターパターン**: `?term` (いずれかを含む) が使えない。RequestId での絞り込みでしか使わず、MiniStack では RequestId が取れない (3.) ので、ローカルでは使われない。

MiniStack 上の Lambda (`runner-steps`、`orchestrator`、`pipeline-starter`) は MiniStack のコンテナの中で動き、Docker Compose のネットワーク越しに PostgreSQL (`postgres:5432`) に接続する。e2e では testcontainers で同じ構成 (共有ネットワークとエイリアス) を作る。

上記以外の差や Scheduler のリトライ・`FlexibleTimeWindow` などは、デプロイ後に実環境で確認する。

### 2.10 監視

ジョブの失敗は Slack 通知でジョブの持ち主に届く。CloudWatch のアラームは、このシステム自身の不調を運用者に知らせる (`infra/modules/observability`、SNS トピック → `alarm_emails` のメールと、Amazon Q Developer in chat applications 経由の Slack チャンネル `alarm_slack_channels`)。トピックはカスタマーマネージドキーで暗号化する。AWS マネージドキー (`alias/aws/sns`) のキーポリシーは CloudWatch に使わせられず、アラームが publish できないため。Amazon Q Developer の API はすべてのリージョンにはない (東京にもない) ので、チャンネルの設定は常に `us-west-2` に作る (設定自体はグローバルで、どのリージョンのトピックも購読できる)。

| アラーム                 | 条件                                                                                                                                            |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `<role>-errors`          | システムの Lambda (API、config-apply、reconciler、runner-steps、orchestrator、pipeline-starter、notifier、retention) のエラーが 5 分で 1 件以上 |
| `reconciler-not-running` | reconciler が 3 周期 (30 分) 呼ばれていない (データがないことも異常とみなす)                                                                    |
| `<role>-dead-letters`    | 通知・Scheduler の DLQ にメッセージがある                                                                                                       |
| `api-5xx`                | Function URL の 5xx (`Url5xxCount`) が 5 分で 5 件以上 (API は想定外のエラーを 500 で返すので Lambda のエラーにならない)                        |

ダッシュボード (環境名と同じ名前) には、ジョブの実行数 (job-runner の Started / Succeeded / Failed / TimedOut / Aborted)、Lambda のエラーと p95 時間、API のリクエスト・5xx・p95 応答時間、DLQ、DSQL の DPU・トランザクション数・OCC の競合数を並べる。DSQL には容量の上限がないので、容量のアラームは置かない。競合はやり直しで吸収され、やり直しきれなかったときだけ Lambda のエラーとしてアラームになる。

### 2.11 トレース (OpenTelemetry)

OpenTelemetry は 2 つの用途で使う。
1. **システム自身の観測**: 1 つの execution / パイプライン run が、スケジュール → `Prepare` (queue の待ちを含む) → 試行 → 確定 → 下流ノードの起動 → 通知 のどこで遅れた・詰まったかを、1 本のトレースで見られるようにする。§2.10 のメトリクスとアラームは、コンポーネントごとの健全性を見るためにそのまま残す。
2. **ジョブとの接続**: ジョブに親 span の context を渡す。ジョブを OTel で計装すれば、job-jockey の実行からジョブ内部までが 1 本のトレースにつながる。job-jockey はジョブのテレメトリを**集めない**。ジョブを計装するのも、テレメトリを送るのも、各チームの責任とする (job-jockey をチーム横断の観測基盤にしないため)。

#### トレースの単位と ID

Step Functions・EventBridge・SQS をまたぐと、W3C Trace Context は自動では伝わらない (Step Functions が伝えるのは X-Ray のヘッダだけ)。伝播には頼らず、**trace ID と、親になる span の ID を、DB やメッセージにある id から決定的に計算する**。どの Lambda も、手元の id から同じ親を作って span をぶら下げられる。

| 対象                   | trace ID                              | span ID                                                      |
| ---------------------- | ------------------------------------- | ------------------------------------------------------------ |
| パイプライン run       | `x(pipeline_runs.id)`                 | `h("run", runId)`                                            |
| execution (ジョブ単体) | `x(executions.id)`                    | `h("execution", executionId)`                                |
| execution (ノード)     | `x(run の id)` (run のトレースに入る) | `h("execution", executionId)`、親は run の span              |
| 試行                   | execution と同じ                      | `h("attempt", executionId, attempt)`、親は execution の span |
- `h(...)` は、引数を `:` でつないだ文字列の SHA-256 の先頭 8 バイト。
- id は UUIDv7 (先頭 48 ビットが作成時刻のミリ秒で、作成順に並ぶ)。アプリ (`packages/core/src/db/uuid.ts`) で作って各テーブルの `id` にする (DSQL に `uuidv7()` はない)。同じミリ秒の中ではカウンターで順序を保つ。
- trace ID は X-Ray の形式 (先頭 4 バイトが epoch 秒、残り 12 バイトが乱数) にする。X-Ray の OTLP エンドポイント (§7) が受け付けるため。`x(id)` は、id の作成時刻の epoch 秒 4 バイトに、id の下位 12 バイトをつないだもの。下位 12 バイトにはミリ秒の下位 16 ビットが残るので、秒と合わせると id に戻せる (trace ID と id は 1 対 1)。id から計算しない trace ID (API のリクエスト、reconciler の周期) も、epoch 秒 4 バイトと乱数 12 バイトで作る。
- 右 7 バイトは乱数のままなので、W3C の random フラグの要件も満たす。trace ID で決める確率サンプリング (`TraceIdRatioBased`) は、どの Lambda でも同じ判定になる。
- 失敗したノードからの再実行 (§2.5) で作った run は新しいトレースにし、`retry_of` の run の span への span link を張る。引き継いだ `SUCCEEDED` のノードの span は元の run のトレースに残す。
- 計算は `packages/core/src/telemetry` に置く。ドメインロジックが使うのは `@opentelemetry/api` だけ。SDK の初期化 (`@job-jockey/core/telemetry/sdk`) は、各 Lambda のエントリポイント (`withTelemetry`) と local-stack で行う。SDK がなければ no-op になる。
- 計算した ID を持つ span は、SDK の `IdGenerator` に、次に作る span の ID として渡して作る。span は時刻を指定して後から記録する (DB にある時刻を使う)。

#### span

| span                 | 出す場所                                         | 時間                          | 主な属性 (`jobjockey.*`)                                                          |
| -------------------- | ------------------------------------------------ | ----------------------------- | --------------------------------------------------------------------------------- |
| `pipeline_run`       | 終わった run の掃除 (§2.7)                       | `created_at` 〜 `finished_at` | pipeline、trigger、status、schedule_lag_ms。再実行なら `retry_of` への link       |
| `execution`          | 終わった execution の掃除 (§2.7)                 | `created_at` 〜 `finished_at` | job、trigger、status、attempts、schedule_lag_ms、queue_wait_ms                    |
| `prepare`            | `Prepare` (判定したとき)                         | 呼び出しの間                  | action (`run`/`wait`/`skip`)、lock_wait_ms                                        |
| `queue_wait`         | queue から抜けた `Prepare`                       | `queued_at` 〜 抜けた時刻     | action (`run`/`skip`)                                                             |
| `attempt`            | `FinishAttempt`                                  | `attemptStartedAt` 〜 終了    | attempt、runner、outcome、`aws.lambda.request_id` / `aws.ecs.task.arn`            |
| `orchestrator.event` | orchestrator のイベントごと                      | 処理の間                      | workflow_status、recorded、event_delay_ms (イベント時刻からの遅れ)、started_nodes |
| `notify`             | notifier のメッセージごと                        | 処理の間                      | notification.event、notification.destination、notification.receive_count          |
| `reconcile.fix`      | reconciler が確定させた execution ごと           | 補正の間                      | fix (`not_started` / `missed_outcome`)。reconciler の span への link              |
- `execution`・`pipeline_run` の span は、通知の生産者 (§2.7) が、終わった行を確保したときに出す。どの経路で終わっても同じコードで 1 回だけ出るため。通知の掃除が動くまで (orchestrator のイベントか、reconciler の周期) は親 span がないので、トレースビューアには親のない子 span として出る。
- 通知のメッセージには `traceparent` (対象の execution / run の span) を入れ、notifier はそれを親にする。
- API のリクエストは、リクエスト単位の別のトレースにする (`apps/api/src/telemetry.ts`。span 名は `POST /jobs/{name}/runs` のような RPC のパス)。手動実行・停止・再実行では、対象の execution / run の span への span link を張る。
- reconciler の 1 周期そのものも、別のトレースにする。
- スケジュールの遅延・queue の待ち・ロック待ちは、まず span の属性として記録する。アラームが必要になったら、メトリクスに格上げする。

#### ジョブへの伝播

- `Prepare` が 1 回目の試行の、`FinishAttempt` がリトライする次の試行の `traceparent` (`00-<trace ID>-<attempt の span ID>-<flags>`) を計算する。それぞれ Lambda の `context.traceparent` と、ECS の環境変数 `TRACEPARENT` に入れる。ステートマシンの定義は変えない (payload と環境変数はもともと `Prepare` / `FinishAttempt` が作っている)。
- ジョブの約束事 (推奨): OTel で計装するなら、この `traceparent` を親にする。ログには `trace_id` を出す。
- 同じ AWS アカウントの同じバックエンドに送れば、job-jockey の span とジョブの span が 1 本のトレースになる。

#### 送信先とローカル

- Lambda は VPC 外にあるので、SDK から OTLP/HTTP で直接送る。Collector の Lambda extension (ADOT Layer) はコールドスタートが延びるので使わない。終了前に `forceFlush` する。
- サンプリング: execution / run のトレースは件数が少ないので全件 (`jobjockey.execution.id` / `jobjockey.pipeline_run.id` を持つ span は必ず残し、その子は親に従う)。API のリクエストは比率で間引く (`OTEL_TRACES_SAMPLER_ARG`、既定 1)。
- 送信先は `OTEL_EXPORTER_OTLP_ENDPOINT` だけで切り替える。未設定なら SDK を初期化しない。Terraform では `runner`・`notifications` モジュールの `telemetry_environment` で渡す。AWS 側のバックエンドは未決 (§7) なので、AWS の環境 (と API、reconciler) にはまだ渡していない。
- ローカル: Docker Compose の Jaeger (UI は http://localhost:16686) に送る。local-stack の API は `localhost:43180`、MiniStack の中の Lambda は compose のネットワークで `jaeger:4318` に送る。
- コンソール: 実行詳細と run 詳細に、トレースへのリンクを出す。trace ID は id から計算できるので、DB のカラムは足さない。API のレスポンス (`Execution` / `PipelineRun`) に `trace_id` を足し、リンクは `/config.json` の `traceUrlTemplate` (`{traceId}` を 32 桁の 16 進数に、`{xrayTraceId}` を X-Ray のコンソールの表記 `1-<先頭 8 桁>-<残り 24 桁>` に置き換える。X-Ray なら `https://<region>.console.aws.amazon.com/cloudwatch/home?region=<region>#xray:traces/{xrayTraceId}`。Terraform の `trace_url_template`、ローカルは Jaeger) から作る。未設定なら出さない。
- ログ取得 (§2.6) は今のまま。ジョブのログが `trace_id` を出すようになれば、時間帯で絞り込むときに別の呼び出しのログを除けるので、そのときに検討する。

## 3. データモデル

| テーブル                    | 主なカラム                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `jobs`                      | id, name (unique), description, runner (`lambda`/`ecs`), target jsonb, default_input jsonb, timeout_sec, retry jsonb, concurrency jsonb, notifications jsonb, log_config jsonb, owner_team, config_revision, deleted_at                                                                                                                                                                                                             |
| `pipelines`                 | id, name (unique), description, nodes jsonb, concurrency jsonb, timeout_sec, notifications jsonb, owner_team, config_revision, deleted_at                                                                                                                                                                                                                                                                                           |
| `schedules`                 | id, target_type (`job`/`pipeline`), target_id, name, description, expression, timezone, enabled, input jsonb, start_at, end_at, activation jsonb (`{ maxMinutes }`), active_until, activated_by, scheduler_name。active_until と activated_by は operator のアクティベーションの状態 (§4) で、設定の反映が config/ から書かない唯一の列 |
| `notification_destinations` | id, name (unique), type (`slack_webhook`), secret_name, channel_label                                                                                                                                                                                                                                                                                                                                                               |
| `executions`                | id, job_id, schedule_id, trigger (`scheduled`/`manual`/`pipeline`), triggered_by, pipeline_run_id, node_id, override jsonb, sfn_execution_arn, status (`PENDING`/`RUNNING`/`SUCCEEDED`/`FAILED`/`TIMED_OUT`/`ABORTED`/`SKIPPED`), scheduled_at, started_at, finished_at, error jsonb, output jsonb, attempts jsonb (試行ごとの結果と RequestId / task ARN), job_snapshot jsonb, queued_at, notified_at, long_running_notified jsonb |
| `pipeline_runs`             | id, pipeline_id, schedule_id, trigger, triggered_by, override jsonb, status (`PENDING` は queue で待っている), pipeline_snapshot jsonb, retry_of, error jsonb (飛ばした・止めた・タイムアウトした・失敗したノード), scheduled_at, started_at, finished_at, notified_at, long_running_notified jsonb。`(schedule_id, scheduled_at)` は一意                                                                                           |
| `pipeline_run_nodes`        | pipeline_run_id, node_id, status (+ `UPSTREAM_FAILED`), execution_id                                                                                                                                                                                                                                                                                                                                                                |
| `config_revisions`          | id, git_sha, applied_by, applied_at, diff jsonb                                                                                                                                                                                                                                                                                                                                                                                     |
| `audit_logs`                | id, actor, actor_type (`user`/`client`/`ci`), action, resource_type, resource_id, detail jsonb, at                                                                                                                                                                                                                                                                                                                                  |

削除されたジョブ / パイプラインは `deleted_at` を立てる論理削除にする。実行履歴から参照され続けるため。

## 4. 設定ファイル

デプロイする組織の運用リポジトリの `config/` に集約する。このリポジトリには組織固有の値を置かない ([deployment.md](deployment.ja.md))。

```
config/
  jobs/<name>.yaml
  pipelines/<name>.yaml
  notifications/<name>.yaml
  envs/{dev,stg,prd}.yaml     # 環境差分 (変数、ジョブ単位の上書き、enabled など)
```

```yaml
# config/jobs/daily-report.yaml
apiVersion: job-jockey/v1
kind: Job
metadata:
  name: daily-report
  ownerTeam: data-platform
spec:
  runner: lambda
  target:
    functionArn: arn:aws:lambda:${AWS_REGION}:${AWS_ACCOUNT_ID}:function:jobs-daily-report
  input: { reportType: daily }
  timeoutSeconds: 600
  retry: { maxAttempts: 2, intervalSeconds: 30, backoffRate: 2 }
  concurrency: { policy: skip, max: 1 }
  schedules:
    - name: weekday-morning
      cron: "0 9 ? * MON-FRI *"
      timezone: Asia/Tokyo
  notifications:
    - on: [failure, timeout]
      destination: data-platform-alerts
  manualRun:
    overridable: [input, timeoutSeconds] # 手動実行時に上書きを許すフィールド
```

### 反映フロー

- PR: CI が `jojo validate` (全環境の静的な検証) を実行する。`config/` を変える PR では、`jojo diff --env dev|stg|prd` の結果を環境ごとに PR にコメントする (運用リポジトリの `config.yml` ワークフロー)。
- main へのマージ: dev に自動で apply する。stg / prd は GitHub Environments の承認を経て apply する (`deploy` ワークフロー)。
  - その環境の最後に成功したデプロイから `config/` しか変わっていなければ、Terraform・マイグレーション・コンソールは飛ばし、`jojo apply` だけを行う。ほかにも変わっていれば、従来どおり全体をデプロイして最後に設定を反映する (マイグレーションの後に反映するため)。入力 `full` で全体のデプロイを強制できる。
- `jojo` は `config/` の YAML を読んで Lambda に送るだけで、検証と反映はサーバー側で行う。クライアントを信用しないため。
- **検証**: 静的な検証 (スキーマ、名前とファイル名の一致、変数の置換、参照、DAG の循環) と、AWS 側の確認 (ジョブの Lambda / Task Definition が同じアカウント・リージョンにあり `job-jockey:managed=true` タグを持つこと、Task Definition のタスクロール・実行ロールが同じアカウントの `/job-jockey/` 配下 (`/job-jockey/system/` を除く) にあること、ECS クラスターと通知先シークレットがあること)。どちらも plan の時点で行うので、PR で分かる。
- **apply**: `config-apply` Lambda が、`locks` テーブルの `config-apply` 行を FOR UPDATE で取った 1 トランザクションの中で、現在の状態の読み込み → 差分計算 → DB 更新を行う。変更があれば `config_revisions` に git SHA と差分を、`audit_logs` に実行者を記録する。
- **Scheduler への反映**: DB のコミット後に、DB の状態に Scheduler を合わせる (作成・更新・削除)。DB が正であり、Scheduler の更新に失敗しても DB は戻さない。失敗は apply の結果として返し、次の apply か reconciler (10 分ごと) が直す。変更がない apply でも同期は行う。
- **Scheduler グループはこのシステム専用**: Terraform が作るのはグループ (`infra/modules/scheduler`) だけで、中のスケジュールは config-apply と reconciler だけが管理する。同期は DB にないスケジュールをグループから削除するので、Terraform (`aws_scheduler_schedule`) や手でこのグループにスケジュールを足すと、10 分以内に消える。ジョブ以外のスケジュールは別のグループに置く。スケジュール自体にはタグを付けられないので、job-jockey の管理下であることはグループのタグ `job-jockey:managed=true` で示す。
- 設定ファイルから消えたリソースは削除扱い (Scheduler も削除、DB は論理削除。通知先は参照されないので物理削除)。
- Scheduler のスケジュール名は `<job|pipeline>.<名前>.<スケジュール名>`。64 文字を超える場合は切り詰めてハッシュを付ける。スケジュールの入力は id だけで、定義やスケジュールの `input` は実行時に DB から読む。
- **権限の分離**: 同じコードを 2 つの Lambda としてデプロイする。`config-apply` (deploy ワークフローだけが呼べる) と、`config-plan` (`CONFIG_APPLY_MODE=plan` で apply を拒否し、Scheduler への書き込み権限も持たない)。PR のワークフローが引き受けられるロールは `config-plan` しか呼べないので、PR から設定を反映することはできない。
- スケジュールのターゲットは名前を固定した ARN (`<name>-job-runner`、`<name>-pipeline-starter`) で、`runner` モジュールが同じ名前で job-runner と pipeline-starter を作る。

### コンソール / API からの操作

- 永続的な変更 (定義、スケジュール、有効/無効) は一切できない。変更は PR で行う。
- 許可する操作:
  - ジョブ / パイプラインの手動実行。`manualRun.overridable` に列挙したフィールドだけ、その実行限りで上書きできる。上書き内容は `executions.override` に記録するが、定義には保存しない。
  - 実行中の execution / pipeline run の停止。停止は定義の変更ではなく実行への操作なので許可する (`operator` ロール / `execute` scope)。
  - スケジュールのアクティベーション: 設定に `activation: { maxMinutes }` がある無効なスケジュールを 1〜`maxMinutes` 分だけ有効にでき ([config.md](config.ja.md))、途中で止めることもできる。たとえばデモ用ジョブを 30 分だけ毎分動かす。期限付きの一時的な操作であって、定義の変更ではない。`enabled` は `false` のままで、アクティベーションは定義の横 (`schedules.active_until`、`activated_by`) に記録する。`operator` ロール / `execute` scope が必要で、監査ログに残す (`schedule.activate`、`schedule.deactivate`)。
- スケジュールの一時停止は、緊急時も含めて PR で `enabled: false` にして行う。

アクティベーションでスケジュールが動く仕組み:

- Scheduler への同期 (設定の反映、reconciler) は、スケジュールが有効なとき、または `active_until` が未来の間、`ENABLED` にする。アクティベーションだけで有効になっているときは Scheduler の終了日時を `active_until` (スケジュールの `endAt` の方が早ければそちら) にするので、同期がなくても Scheduler が時間どおりに止める。その後の最初の同期 (遅くとも 10 分以内の reconciler) が無効に戻して終了日時を外し、以降はそのまま変わらない。
- API は、アクティベーションと停止のたびに、そのスケジュール 1 つを Scheduler にすぐ反映する (reconciler を待たない)。API に許すのはグループ内のスケジュールの更新 (`UpdateSchedule` と scheduler ロールの受け渡し) だけで、作成と削除はできない。この更新に失敗してもアクティベーションは記録したままにしてログに出し、10 分以内に reconciler が反映する。
- 有効になっている間にもう一度アクティベーションすると、その時点から数え直す (延長にも短縮にも使える)。有効なスケジュールはそもそも動いているので、アクティベーションは 400。
- 実行は通常のスケジュール実行 (`trigger: scheduled`) で、同時実行の制御、通知、履歴は変わらない。
- 設定の反映は、スケジュールが `activation` を持ち無効のままである限り、アクティベーションを残す (スケジュールの他の項目が変わっても残す)。`activation` を消すか、スケジュールを有効にする更新で終わり、スケジュール (やそのジョブ・パイプライン) の削除でも終わる。`maxMinutes` を減らしても、期間中のアクティベーションは短くならない。

コンソールの画面 (`apps/web`):

| パス                                       | 内容                                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `/jobs`, `/jobs/{name}`                    | 一覧。詳細は定義、スケジュール (アクティベーションを含む)、手動実行フォーム、最近の実行 |
| `/pipelines`, `/pipelines/{name}`          | 一覧。詳細はノードのグラフと表、定義、スケジュール (アクティベーションを含む)、手動実行フォーム、最近の run |
| `/executions?job=&status=&cursor=`         | 実行履歴 (絞り込みとページはアドレスに持つ)                                                                            |
| `/executions/{id}`                         | 概要、試行、入力 (上書き) と出力、エラー、ログ (実行中は追従)、停止                                                    |
| `/pipeline-runs?pipeline=&status=&cursor=` | run の履歴                                                                                                             |
| `/pipeline-runs/{id}`                      | ノードの状態を色分けしたグラフ (ノードから execution へ移動できる)、ノードの表、概要、停止、失敗したノードからの再実行 |
| `/audit?action=&cursor=`                   | 監査ログ (手動実行・停止・再実行・スケジュールのアクティベーション・設定の反映)。対象の execution / run / ジョブまたはパイプライン / 設定の変更へのリンク |
| `/config-revisions/{id}`                   | 設定の反映 1 回分の変更 (git SHA、変更したリソースとフィールド)                                                        |
- 実行中の execution / run は 3 秒ごと、一覧は 10 秒ごとに読み直す。
- 手動実行・停止・アクティベーションのボタンは、`/me` の権限に `execute` があるときだけ出す (API 側でも拒否される)。停止とアクティベーションの停止は確認ダイアログを挟む。
- 手動実行フォームは、開くたびに Idempotency-Key を 1 つ作る。二重送信や、応答が届かなかったときの再送で、run が 2 つできない。
- グラフは、上流の深さで列を決める (左から右)。描画は SVG で、ライブラリは使わない。
- UI ライブラリは使わず、スタイルは `src/styles.css` に置く (ライト / ダークはシステム設定に従う)。

## 5. API (v1)

```
GET    /api/v1/me
GET    /api/v1/jobs                          GET /api/v1/jobs/{name}
GET    /api/v1/pipelines                     GET /api/v1/pipelines/{name}
GET    /api/v1/schedules?targetType=&target=
POST   /api/v1/jobs/{name}/runs              (手動実行。override 付き。Idempotency-Key ヘッダ対応)
POST   /api/v1/pipelines/{name}/runs         (手動実行。override 付き。Idempotency-Key ヘッダ対応)
POST   /api/v1/jobs/{name}/schedules/{schedule}/activations             (スケジュールのアクティベーション。body は { minutes })
POST   /api/v1/jobs/{name}/schedules/{schedule}/activations/stop        (アクティベーションを途中で終える)
POST   /api/v1/pipelines/{name}/schedules/{schedule}/activations        (ジョブと同じ)
POST   /api/v1/pipelines/{name}/schedules/{schedule}/activations/stop
GET    /api/v1/executions?job=&status=&from=&to=&cursor=
GET    /api/v1/executions/{id}
POST   /api/v1/executions/{id}/stop
GET    /api/v1/executions/{id}/logs?nextToken=&since=&tail=&olderToken=
GET    /api/v1/pipeline-runs?pipeline=&status=&cursor=
GET    /api/v1/pipeline-runs/{id}            (ノードごとの状態を含む)
POST   /api/v1/pipeline-runs/{id}/stop
POST   /api/v1/pipeline-runs/{id}/retry      (失敗したノードからの再実行。Idempotency-Key ヘッダ対応)
GET    /api/v1/audit-logs?action=&actor=&resourceId=&cursor=
GET    /api/v1/config/revisions?cursor=      GET /api/v1/config/revisions/{id}
```

- 定義は `packages/proto/proto/jobjockey/v1/*.proto` (protobuf, buf で lint / 互換性チェック / コード生成)。gRPC は使わず、各 RPC に付けたオプション `(http)` (メソッドとパス) と `(permission)` から、ルート・認可・クライアントを導く。`/health` (死活確認) だけは proto の外の JSON。
- ボディは `application/x-protobuf` か、protobuf の JSON 形式の `application/json`。応答は `Accept` に protobuf があればバイナリ、なければ JSON (curl 向け)。GET は path と query (キーは JSON のフィールド名) から、POST はボディからリクエストを組み立てる (path の値がボディより優先)。知らない query パラメータは 400。
- 入力の形 (UUID、名前、範囲、enum) は protovalidate で検証する。DB や状態に依存する規則 (overridable、存在、409) は core のサービスで見る。`config/` の YAML の検証は API とは別で、zod のまま。
- SPA と e2e は `@job-jockey/proto` の `createClient` で型安全に呼ぶ (バイナリ)。
- リファレンスは `packages/proto/doc/api.md`。`buf generate` のときに自前のプラグイン (`packages/proto/src/doc.ts`) が `.proto` のコメント・`(http)`・`(permission)`・protovalidate のルールから生成し、CI で最新か確かめる。
- エラーは `jobjockey.v1.Error { message }` で返す (入力の検証エラーも同じ形)。手動実行の `override` が `manualRun.overridable` にない項目を含むときは 400。設定に `activation` がないスケジュール、有効なスケジュール、`maxMinutes` を超える分数のアクティベーションも 400。動いていないアクティベーションの停止は 409。
- パイプラインの手動実行は、run を記録したあとノードの起動に失敗しても 202 を返す (起動できなかったノードは reconciler が起動する)。同時実行ポリシーで飛ばされたときも 202 で、run は `SKIPPED`。
- `Idempotency-Key` は呼び出し元 (ユーザー / M2M クライアント) ごと。同じキーで同じリクエストなら最初の execution を返し、違うリクエストなら 400、最初のリクエストが処理中なら 409。起動に失敗したときはキーを解放する。
- Hono の `hono/aws-lambda` アダプタで Function URL のイベント (payload format 2.0) を処理する。

## 6. リポジトリ構成

```
apps/
  web/              React + Vite + TanStack Query/Router
  api/              Hono (Function URL → Lambda)。packages/proto の RPC を HTTP で提供
  workers/          config-apply, migrate, reconciler, runner-steps (job-runner の Prepare / FinishAttempt), orchestrator, pipeline-starter, notifier, retention
  jojo/             設定ファイルの validate / diff / apply CLI
packages/
  proto/            API の .proto と生成コード, HTTP の送受信, 型付きクライアント
  core/             ドメインロジック, Drizzle スキーマ, 設定 (スキーマ, 検証, plan, apply, Scheduler 同期), 実行 (準備, 試行, 確定, 手動実行, 停止, ログ), パイプライン (run の開始・前進・停止・再実行, triggerRule, queue), スケジュールのアクティベーション, 通知, 監査ログ, 保持期間 (古い実行のアーカイブ), ポートと AWS アダプター
  local-stack/      ローカル開発: モック IdP, API サーバー, サンプル設定
infra/
  modules/          auth, database, api, frontend, scheduler, config_sync, runner, notifications, retention, observability
  envs/example/     デプロイ環境の root module の雛形 (S3 backend + use_lockfile)。運用リポジトリの infra/envs/<env> にコピーする
  envs/local/       MiniStack 用の root module (ローカル開発、e2e)
  bootstrap/        tfstate バケット, GitHub Actions 用 OIDC ロール (deploy 用と config-plan 用)
docs/
```

- pnpm workspaces。Lambda は esbuild でバンドルする。
- Terraform は Lambda の zip を参照する。CI でビルドしてから `terraform apply` する。
- CI からは各アカウントに OIDC で AssumeRole する。

## 7. 未決事項

1. 環境ごとの AWS アカウント ID、CloudFront のカスタムドメインとその ACM 証明書、許可する egress IP (オフィスや VPN など)
2. Google Workspace の SAML アプリ作成 (Workspace 管理者の作業) と、ロールに対応させる Google グループ名
3. トレースのバックエンド (§2.11)。第一候補は X-Ray の OTLP エンドポイント (CloudWatch Transaction Search)。ジョブと同じアカウントに閉じ、チームが追加の契約なしに同じバックエンドへ送れるため。SigV4 の署名が要ることと、X-Ray の形式にした trace ID (§2.11) が実際に受け付けられることを確認する

## 8. マイルストーン

1. **基盤**: bootstrap, DB, Cognito (SAML + M2M), API の骨組み (Hono + JWT 認証), フロントエンド配信 (S3 + CloudFront + WAF + Function URL), CI, マイグレーション
2. **設定と同期**: 設定スキーマ、`jojo` (validate / diff)、`config-apply`、Scheduler との同期、reconciler
3. **ジョブの実行**: job-runner ステートマシン、手動実行 (override) と停止、実行の記録、同時実行制御 (allow / skip)、ログ取得
4. **パイプライン**: DAG の検証、orchestrator、fan-out / fan-in、`triggerRule`
5. **コンソール**: ジョブ / パイプラインの一覧と詳細、手動実行、実行履歴、パイプライン run の可視化、ログビューア
6. **通知と運用**: Slack 通知、監査ログ、queue ポリシー、ダッシュボードとアラーム、long_running 通知、失敗したノードからの再実行
7. **トレース**: trace ID / span ID の計算、システムの Lambda と API の span、ジョブへの `traceparent` の伝播、ローカルの Jaeger、コンソールのトレースへのリンク
