# job-jockey

社内向けのジョブスケジューラー。EventBridge Scheduler + Step Functions で、Lambda / ECS Fargate のジョブを実行する。設計は [docs/design.md](docs/design.md)、設定ファイルの書き方は [docs/config.md](docs/config.md)、ジョブの載せ方は [docs/adding-a-job.md](docs/adding-a-job.md) を参照。ジョブの定義と環境ごとの値は、デプロイする組織の運用リポジトリに置く (「デプロイ」を参照)。

## 構成

```
apps/api        Hono API (CloudFront → Function URL → Lambda)
apps/web        React コンソール (S3 + CloudFront)
apps/workers    Cognito トリガー、DB マイグレーション、config-apply、reconciler、job-runner のステップ、orchestrator、pipeline-starter、retention などの Lambda
apps/jojo       設定ファイルの validate / diff / apply CLI
packages/core   共有ドメインロジック、Drizzle スキーマ、マイグレーション、設定の検証と反映、ジョブの実行、ポートと AWS アダプター
packages/local-stack  ローカル開発・e2e 用のモック IdP、ローカルルーティング、サンプル設定
infra/          Terraform (bootstrap / modules / envs/{example,local})
```

## 開発

ツールのバージョンは [mise](https://mise.jdx.dev/) で固定している。

```sh
mise install
pnpm install
pnpm lint && pnpm typecheck && pnpm test   # lint には関数の複雑さの上限チェックも入る (docs/complexity.md)
pnpm build      # Lambda の bundle (apps/*/dist) とコンソールのビルド
```

### ローカル開発環境

AWS アカウントなしで、手元だけで開発できる。必要なのは Docker と、mise で入る Terraform だけ。

```sh
pnpm dev        # http://localhost:5173 を開く
pnpm dev:down   # PostgreSQL と MiniStack を止める (DB のデータは volume に残る)
```

`pnpm dev` は次をまとめて起動する。

| 役割       | ローカル                                                                                                                   | AWS での実体                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| コンソール | Vite (`:5173`、HMR)                                                                                                        | S3 + CloudFront                 |
| API        | `packages/local-stack` (`:8787`)。`apps/api` の変更で自動再起動する                                                        | Function URL → Lambda           |
| 認証       | モック OIDC プロバイダー (`:4174`)。誰でも即ログインできる                                                                 | Cognito + Google Workspace SAML |
| DB         | Docker の PostgreSQL 16 (`:54329`)。起動時にマイグレーションを当てる                                                       | Aurora DSQL                     |
| AWS        | Docker の [MiniStack](https://github.com/ministackorg/ministack) (`:45660`)。`infra/envs/local` を Terraform で apply する | EventBridge Scheduler など      |
| 設定       | `packages/local-stack/config` のサンプル設定を反映する                                                                     | `config/`                       |
- コンソール (`http://localhost:5173`) では、ジョブ・パイプラインの一覧と詳細、手動実行、実行履歴、パイプライン run のグラフと再実行、ログ、監査ログを見られる (画面の一覧は docs/design.md §4)。
- Slack 通知は local-stack が受ける (サンプルのジョブ `extract` は失敗すると `local-alerts` に通知する)。届いたものは local-stack のログ (`Slack ...`) と `curl -s localhost:8787/__dev/slack` で見られる。
- Vite が `/api`、`/config.json`、`/__dev` を local-stack に proxy するので、CloudFront と同じく同一オリジンで動く。
- モック IdP の署名鍵と、ログインするユーザーは `packages/local-stack/.state/` に保存される。API が再起動してもログインは切れない。
- ログインするユーザーとロールは切り替えられる。切り替えた後は、ログアウトすると反映される。

  ```sh
  pnpm dev:user alice viewer      # viewer として
  pnpm dev:user bob operator      # operator として
  pnpm dev:user carol             # ロールなし (API はすべて 403)
  ```

- M2M クライアントとして API を叩くこともできる。API の定義は `packages/proto/proto` (protobuf) で、`Accept: application/x-protobuf` ならバイナリ、curl のようにそれ以外なら protobuf の JSON 形式で答える (enum は `EXECUTION_STATUS_SUCCEEDED` のような名前、単体の取得は `{"execution": {...}}` のように包まれる)。TypeScript からは `@job-jockey/proto` の `createClient` で呼べる。エンドポイントとメッセージの一覧は [packages/proto/doc/api.md](packages/proto/doc/api.md)。

  ```sh
  token=$(curl -s localhost:4174/token -d grant_type=client_credentials -d client_id=local-m2m \
    -d scope="job-jockey/read job-jockey/execute" | jq -r .access_token)
  curl -s localhost:5173/api/v1/me -H "authorization: Bearer $token"
  ```

- ジョブは MiniStack 上の job-runner ステートマシンで実際に動く (サンプルのジョブ `extract` は 5 分ごと)。手動で実行するには:

  ```sh
  curl -s localhost:5173/api/v1/jobs/extract/runs -H "authorization: Bearer $token" \
    -H 'content-type: application/json' -d '{"input": {"sleepSeconds": 10}}'   # sleepSeconds / fail はサンプルのジョブ用
  curl -s localhost:5173/api/v1/executions/<id> -H "authorization: Bearer $token"
  curl -s localhost:5173/api/v1/executions/<id>/logs -H "authorization: Bearer $token"
  curl -s -X POST localhost:5173/api/v1/executions/<id>/stop -H "authorization: Bearer $token"
  ```

- パイプラインも同じように動く (サンプルの `sample-etl` は 2 つの `extract` が `load` に fan-in する)。

  ```sh
  curl -s localhost:5173/api/v1/pipelines/sample-etl/runs -H "authorization: Bearer $token" \
    -H 'content-type: application/json' -d '{"input": {"sleepSeconds": 5}}'
  curl -s localhost:5173/api/v1/pipeline-runs/<id> -H "authorization: Bearer $token"      # ノードごとの状態
  curl -s -X POST localhost:5173/api/v1/pipeline-runs/<id>/stop -H "authorization: Bearer $token"
  ```

- job-runner とパイプラインの Lambda (`apps/workers` の `runner-steps`、`orchestrator`、`pipeline-starter`) は MiniStack の中で動く。変更したら `pnpm dev:infra` でビルドしてデプロイし直す (`pnpm dev` も最初にこれを行う)。
- 設定の反映は `jojo` をローカル向けに動かして行う。MiniStack 上の Scheduler にスケジュールが登録される。

  ```sh
  pnpm dev:apply                              # サンプル設定を反映する (pnpm dev も最初に実行する)
  pnpm dev:jojo diff                          # 差分だけ見る
  ```

- 古い実行履歴のアーカイブ (retention Lambda、docs/design.md §2.8) は、ローカルでは定期実行しない。`pnpm dev:retention` で同じ処理をその場で動かすと、MiniStack のバケット `job-jockey-local-archive` に書き出してから DB から消す。期間は `EXECUTION_RETENTION_DAYS` (既定 180) と `IDEMPOTENCY_KEY_RETENTION_DAYS` (既定 7) で変えられる。
- MiniStack には AWS CLI で入れる: `AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test aws --endpoint-url http://localhost:45660 --region ap-northeast-1 scheduler list-schedules --group-name job-jockey-local`
- DB には `psql postgres://job_jockey:job_jockey@localhost:54329/job_jockey` で入れる。
- デプロイ済み環境の API と Cognito を使う場合は `API_ORIGIN=https://<console domain> pnpm --filter @job-jockey/web dev` とする。その環境の Cognito で `http://localhost:5173` がコールバックとして許可されている必要がある (`infra/envs/example/terraform.tfvars.example` の `extra_app_origins`)。

#### ECS のジョブを載せる

ローカルでは ECS のジョブは実行しない (docs/design.md §2.9 の 5.)。ただし、設定の反映とコンソールでの表示は試せる。

`jojo` は、クラスターと Task Definition が MiniStack にあることを確かめる。MiniStack は再起動すると状態を失うので、これらは CLI で手作業で作るのではなく、`infra/envs/local/main.tf` に書く。そうすれば `pnpm dev` (`pnpm dev:infra`) のたびに作り直される。
1. `infra/envs/local/main.tf` にクラスター、ロール、Task Definition を足す。ロールは `/job-jockey/` パスの下に置き、Task Definition にはタグ `job-jockey:managed=true` を付ける (docs/adding-a-job.md と同じ条件)。

   ```hcl
   resource "aws_ecs_cluster" "jobs" {
     name = "jobs"
   }

   resource "aws_iam_role" "sample_ecs_task" {
     name = "sample-ecs-task"
     path = "/job-jockey/"
     assume_role_policy = jsonencode({
       Version   = "2012-10-17"
       Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ecs-tasks.amazonaws.com" } }]
     })
   }

   resource "aws_cloudwatch_log_group" "sample_ecs_job" {
     name = "/ecs/sample-ecs-job"
   }

   resource "aws_ecs_task_definition" "sample_ecs_job" {
     family                   = "sample-ecs-job"
     requires_compatibilities = ["FARGATE"]
     network_mode             = "awsvpc"
     cpu                      = "256"
     memory                   = "512"
     task_role_arn            = aws_iam_role.sample_ecs_task.arn
     execution_role_arn       = aws_iam_role.sample_ecs_task.arn
     container_definitions = jsonencode([{
       name      = "main"
       image     = "public.ecr.aws/docker/library/alpine:3.22"
       essential = true
       command   = ["sh", "-c", "echo \"input: $JOB_INPUT\""]
       logConfiguration = {
         logDriver = "awslogs"
         options = {
           awslogs-group         = aws_cloudwatch_log_group.sample_ecs_job.name
           awslogs-region        = "ap-northeast-1"
           awslogs-stream-prefix = "sample"
         }
       }
     }])
     tags = { "job-jockey:managed" = "true" }
   }
   ```

2. `packages/local-stack/config/jobs/sample-ecs.yaml` を書く。

   ```yaml
   apiVersion: job-jockey/v1
   kind: Job
   metadata:
     name: sample-ecs
     ownerTeam: platform
     description: Sample ECS job (registered only; not run locally)
   spec:
     runner: ecs
     target:
       clusterArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:cluster/jobs
       # リビジョンを書かない。MiniStack を再起動すると、リビジョンは 1 から振り直されるため。
       taskDefinitionArn: arn:aws:ecs:ap-northeast-1:${AWS_ACCOUNT_ID}:task-definition/sample-ecs-job
       containerName: main
       subnets: [subnet-00000000] # MiniStack では使われないが、書式の検証は通す必要がある
       securityGroups: [sg-00000000]
     timeoutSeconds: 600
     manualRun:
       overridable: [input]
   ```

3. `pnpm dev:infra && pnpm dev:apply` で反映する。`pnpm dev` を起動し直してもよい。

YAML だけを置いて手順 1 を省くと、`pnpm dev:apply` と e2e の config の反映が `... does not exist` で失敗する。

実際にコンテナを動かしたい場合は、MiniStack に Docker ソケットをマウントする (`compose.override.yaml` に `services.ministack.volumes: ["/var/run/docker.sock:/var/run/docker.sock"]` を書く)。こうするとエミュレーターがホストの Docker を操作できるようになる。また、MiniStack での `ecs:runTask.sync` は未検証なので、手元で一時的に試すときだけにし、リポジトリにはコミットしない。

### テスト

| 種類           | コマンド                                | 内容                                                                                                                                                                                                                                                 |
| -------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ユニット       | `pnpm test`                             | 各パッケージの `test/` に置く。Vitest でカバレッジを取り、閾値 (lines / functions / statements 90%、branches 85%) を下回ると失敗する。AWS はポートのインメモリ実装 (`@job-jockey/core/testing`)、DB は PGlite (プロセス内の PostgreSQL) で置き換える |
| e2e            | `pnpm test:e2e`                         | `e2e/`。ビルドしたうえで、下の内訳を実行する。Docker、Terraform と Playwright の Chromium (`pnpm --filter @job-jockey/e2e exec playwright install chromium`) が必要                                                                                  |
| e2e (開発環境) | `pnpm --filter @job-jockey/e2e e2e:dev` | 同じブラウザ e2e を `pnpm dev` の環境に対して実行する。起動中ならそれを使い、なければ起動する                                                                                                                                                        |
| Terraform      | `pnpm test:infra`                       | `infra/modules/*/tests/`。`terraform test` をモック provider で実行するので、AWS の認証情報は不要                                                                                                                                                    |

e2e の内訳:
- **browser** (Playwright): `e2e/support/stack.ts` でローカルに次を立て、ブラウザからログイン、ディープリンク、権限エラー、セッション失効時の再ログイン、ログアウト、M2M 認可、API からのジョブの手動実行・ログ・停止、パイプラインの手動実行、コンソールの画面 (ジョブの上書き付き手動実行からログまで、停止、パイプライン run のグラフ、viewer の制限) を通しで確認する。
  - Cognito の代わりのモック OIDC プロバイダー
  - CloudFront の代わりのサーバー (`/api/*` を Hono アプリに、それ以外をビルド済みのコンソールに振り分ける)
  - `pnpm dev` と同じ PostgreSQL と MiniStack (`infra/envs/local` とサンプル設定を反映したもの) を、Docker のコンテナで新しく立てる
- **integration / migrations**: Lambda に同梱されるマイグレーションを、Docker の PostgreSQL 16 (Aurora DSQL の互換バージョン) に適用し、制約と、競合したトランザクションのやり直しを確認する。
- **integration / bundles**: Terraform が zip するビルド済み Lambda バンドルを読み込み、Function URL / Cognito 形式のイベントで呼び出す。
- **integration / aws-adapters**: AWS アダプター (ポートの AWS 実装) を MiniStack に対して動かす。ユニットテストではインメモリ実装に置き換えている部分。
- **integration / config-sync**: PostgreSQL と、`infra/envs/local` を apply した MiniStack に対して、config-apply / config-plan / reconciler のバンドルと `jojo` CLI を動かす。
- **integration / job-runner**: 同じ環境で、API から手動実行したジョブが job-runner (MiniStack の中の `runner-steps` バンドル) で動き、結果・リトライ・停止・同時実行の skip・ログが記録されること、スケジュールからの起動、ステータス変更イベント経由の orchestrator、reconciler による補正を確認する。
- **integration / job-runner** (続き): queue ポリシーで待った実行が空きを得て動くこと、失敗と long_running の通知が SQS と MiniStack の中の notifier を経て Slack の代わりの受け口に届くこと。
- **integration / pipelines**: 同じ環境で、パイプラインの run が fan-out / fan-in の順にノードを動かすこと (下流は MiniStack の中の orchestrator が起動する)、`triggerRule` による失敗の伝播と `one_failed`、停止、スケジュールからの起動 (pipeline-starter)、reconciler によるタイムアウト、同時に前進しても下流を 1 回しか起動しないこと (行ロック)、失敗したノードからの再実行を確認する。
- **integration / retention**: PostgreSQL と MiniStack に対して retention のバンドルを動かし、古い実行・パイプライン run が S3 に書き出されてから消えること、古い Idempotency-Key が消えることを確認する。

ローカルでは再現できず、カバーしていないもの:
- Aurora DSQL 固有の挙動 (OCC による競合、非同期のインデックス作成、IAM 認証。DSQL 向けの SQL の変換と、使えない構文の検出はユニットテストでカバーする)
- ジョブのタイムアウト (MiniStack は `TimeoutSecondsPath` を守らない。記録の処理はユニットテストでカバーする)
- ECS のジョブの実行 (MiniStack に Docker ソケットを渡さないため。ユニットテストでカバーする)
- MiniStack と AWS の差 (docs/design.md §2.9 の表)
- 実際の Cognito / Google SAML
- CloudFront / WAF / OAC の実際の署名検証 (local-stack は viewer request 関数と `x-amz-content-sha256` の検査を再現する)
- 実際の Slack への投稿 (local-stack の受け口までは確認する)
- CloudWatch のアラームとダッシュボード (Terraform のテストで設定だけ確認する)

これらはデプロイ後に、実環境で確認する。

スキーマを変えたらマイグレーションを生成する。

```sh
pnpm --filter @job-jockey/core db:generate --name <change>
```

ローカルの DB だけに当てる場合は `pnpm dev:migrate` を使う。

## デプロイ

このリポジトリには、特定の組織の値 (アカウント ID、IP、ドメイン、グループ名、ジョブの定義など) を置かない。デプロイする組織は別に運用リポジトリを作り、このリポジトリを submodule として持つ。

```
job-jockey/                 このリポジトリ (submodule。コミットを固定し、上げるときは PR にする)
infra/envs/<env>/           環境ごとの root module。infra/envs/example をコピーし、module の source を
  main.tf                   ../../../job-jockey/infra/modules/stack にする
  terraform.tfvars          infra/envs/example/terraform.tfvars.example を埋めたもの
  .terraform.lock.hcl
config/                     ジョブ / パイプライン / 通知先 / 環境の定義 (docs/config.md)
.github/workflows/
  deploy.yml                job-jockey/ をビルドして Terraform を apply し、マイグレーションと jojo apply を行う
  config.yml                config/ を変える PR に jojo diff をコメントする
```

- ビルドと `jojo` は `job-jockey/` の中で動かす (`pnpm -C job-jockey build`、`pnpm -C job-jockey jojo apply --config-dir ../config ...`)。Terraform は `job-jockey/apps/*/dist` の bundle を読む。
- deploy ワークフローは `job-jockey/scripts/deploy-scope.sh` で、前回のデプロイから `config/` しか変わっていなければ設定の反映だけにする。submodule のコミットを上げたときは全体をデプロイする。
- このリポジトリが private なら、運用リポジトリのワークフローが submodule を取れるように、読み取り専用の deploy key を登録して秘密鍵を運用リポジトリの secret にする。

### 環境の立ち上げ (AWS アカウントごとに 1 回)

1. 管理者が `infra/bootstrap` を apply する。tfstate のバケットと、運用リポジトリの GitHub Actions 用の OIDC ロールができる。1 つのアカウントに複数の環境を置く場合は、`envs` にすべて並べて 1 回だけ apply する (例: `-var 'envs=["dev","stg","prd"]'`)。tfstate は環境ごとに `job-jockey/<env>/terraform.tfstate` に分かれる。アカウントに GitHub Actions の OIDC プロバイダがすでにある場合 (`EntityAlreadyExists`) は、`-var use_existing_github_oidc_provider=true` を付けてそれを使う。運用リポジトリの OIDC の `sub` が不変 (immutable) 形式の場合は、`gh api repos/<owner>/<運用リポジトリ>/actions/oidc/customization/sub` の `sub_claim_prefix` を `-var github_subject_prefix=...` に渡す (渡さないと deploy で `Not authorized to perform sts:AssumeRoleWithWebIdentity` になる)。

   ```sh
   cd infra/bootstrap
   terraform init
   terraform apply -var 'envs=["dev"]' -var aws_account_id=<account id> -var github_repository=<owner>/<運用リポジトリ>
   ```

2. 運用リポジトリに GitHub の environment (`dev` / `stg` / `prd`) を作り、変数 `AWS_DEPLOY_ROLE_ARN` と `TFSTATE_BUCKET` に bootstrap の output を設定する。`stg` と `prd` には required reviewers を付ける。
   - 運用リポジトリの変数 `AWS_CONFIG_PLAN_ROLE_ARN_DEV` / `_STG` / `_PRD` に、output `config_plan_role_arn` を設定する。PR に `jojo diff` をコメントするのに使う。設定されていない環境は飛ばされる。
3. 運用リポジトリの `infra/envs/<env>/terraform.tfvars` と `config/envs/<env>.yaml` を埋める (アカウント ID、許可する IP、ドメイン、グループ名、アラームの宛先など)。
   - 独自ドメインは、そのドメインの Route 53 ホストゾーンが同じアカウントにあれば `domain_name` と `route53_zone_id` を書く。us-east-1 の ACM 証明書 (DNS 検証) と、CloudFront に向くレコードが作られる。ゾーンが別のアカウントにある場合は、us-east-1 の証明書を `acm_certificate_arn` に渡し、レコードは手で作る。
4. 運用リポジトリの `config/jobs/job-jockey-retention.yaml` に、古い実行履歴を片付ける retention をジョブとして書く (docs/design.md §2.8)。job-jockey は retention を自分では定期実行しないので、これがないと実行履歴が溜まり続ける。関数名は `terraform output retention_function_arn` で確かめられる (`job-jockey-<env>-retention`)。

   ```yaml
   apiVersion: job-jockey/v1
   kind: Job
   metadata:
     name: job-jockey-retention
     ownerTeam: <job-jockey を運用するチーム>
     description: 古い実行履歴をアーカイブして消す
   spec:
     runner: lambda
     target:
       functionArn: arn:aws:lambda:ap-northeast-1:${AWS_ACCOUNT_ID}:function:job-jockey-<env>-retention
     timeoutSeconds: 900 # 関数のタイムアウトと同じ。残りは次の回に回る
     schedules:
       - name: daily
         cron: "0 3 * * ? *"
         timezone: Asia/Tokyo
     concurrency: { policy: skip, max: 1 } # 前の回が残っていれば飛ばす
     notifications:
       - on: [failure, timeout]
         destination: <通知先>
   ```

5. デプロイする。`dev` は運用リポジトリの main への push で自動、`stg` と `prd` は `deploy` ワークフローを手動実行する。デプロイの最後に `config/` が反映される。
6. Google Workspace で SAML アプリを作る。
   - ACS URL と Entity ID には `terraform output saml_sp_settings` の値を入れる。
   - 属性マッピングで、`email` (Primary email) と、グループメンバーシップ (`groups`) を送るようにする。
   - IdP メタデータの XML を運用リポジトリの `infra/envs/<env>/` に置き、`saml_metadata_file` を設定して再デプロイする。
7. M2M クライアントの資格情報は `terraform output -json m2m_clients` で取り出し、利用側の secret に登録する。
