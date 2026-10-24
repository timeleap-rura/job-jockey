# job-scheduler

社内向けのジョブスケジューラー。EventBridge Scheduler + Step Functions で、Lambda / ECS Fargate のジョブを実行する。設計は [docs/design.md](docs/design.md) を参照。

## 構成

```
apps/api        Hono API (Internal ALB → Lambda)
apps/web        React コンソール (S3 + CloudFront)
apps/workers    Cognito トリガー、DB マイグレーション、config-apply、reconciler などの Lambda
apps/jobctl     設定ファイルの validate / diff / apply CLI
packages/core   共有ドメインロジック、Drizzle スキーマ、マイグレーション、設定の検証と反映、ポートと AWS アダプター
packages/local-stack  ローカル開発・e2e 用のモック IdP、ローカルルーティング、サンプル設定
config/         ジョブ / パイプライン / 通知先の定義 (書き方は config/README.md)
infra/          Terraform (bootstrap / modules / envs/{dev,stg,prd,local})
```

## 開発

ツールのバージョンは [mise](https://mise.jdx.dev/) で固定している。

```sh
mise install
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build      # Lambda の bundle (apps/*/dist) とコンソールのビルド
```

### ローカル開発環境

AWS アカウントなしで、手元だけで開発できる。必要なのは Docker と、mise で入る Terraform だけ。

```sh
pnpm dev        # http://localhost:5173 を開く
pnpm dev:down   # PostgreSQL と MiniStack を止める (DB のデータは volume に残る)
```

`pnpm dev` は次をまとめて起動する。

| 役割       | ローカル                                                                                                                   | AWS での実体                        |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| コンソール | Vite (`:5173`、HMR)                                                                                                        | S3 + CloudFront                     |
| API        | `packages/local-stack` (`:8787`)。`apps/api` の変更で自動再起動する                                                        | Internal ALB → Lambda               |
| 認証       | モック OIDC プロバイダー (`:4174`)。誰でも即ログインできる                                                                 | Cognito + Google Workspace SAML     |
| DB         | Docker の PostgreSQL 16 (`:54329`)。起動時にマイグレーションを当てる                                                       | Aurora Serverless v2 (RDS Data API) |
| AWS        | Docker の [MiniStack](https://github.com/ministackorg/ministack) (`:45660`)。`infra/envs/local` を Terraform で apply する | EventBridge Scheduler など          |
| 設定       | `packages/local-stack/config` のサンプル設定を反映する                                                                     | `config/`                           |
- Vite が `/api`、`/config.json`、`/__dev` を local-stack に proxy するので、CloudFront と同じく同一オリジンで動く。
- モック IdP の署名鍵と、ログインするユーザーは `packages/local-stack/.state/` に保存される。API が再起動してもログインは切れない。
- ログインするユーザーとロールは切り替えられる。切り替えた後は、ログアウトすると反映される。

  ```sh
  pnpm dev:user alice viewer      # viewer として
  pnpm dev:user bob operator      # operator として
  pnpm dev:user carol             # ロールなし (API はすべて 403)
  ```

- M2M クライアントとして API を叩くこともできる。

  ```sh
  token=$(curl -s localhost:4174/token -d grant_type=client_credentials -d client_id=local-m2m \
    -d scope="job-scheduler/read job-scheduler/execute" | jq -r .access_token)
  curl -s localhost:5173/api/v1/me -H "authorization: Bearer $token"
  ```

- 設定の反映は `jobctl` をローカル向けに動かして行う。MiniStack 上の Scheduler にスケジュールが登録される。

  ```sh
  pnpm dev:apply                              # サンプル設定を反映する (pnpm dev も最初に実行する)
  pnpm dev:jobctl diff                        # 差分だけ見る
  ```

- MiniStack には AWS CLI で入れる: `AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test aws --endpoint-url http://localhost:45660 --region ap-northeast-1 scheduler list-schedules --group-name job-scheduler-local`
- DB には `psql postgres://job_scheduler:job_scheduler@localhost:54329/job_scheduler` で入れる。
- デプロイ済み環境の API と Cognito を使う場合は `API_ORIGIN=https://<console domain> pnpm --filter @job-scheduler/web dev` とする。その環境の Cognito で `http://localhost:5173` がコールバックとして許可されている必要がある (dev の tfvars では許可済み)。

### テスト

| 種類           | コマンド                                   | 内容                                                                                                                                                                                                                                                    |
| -------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ユニット       | `pnpm test`                                | 各パッケージの `test/` に置く。Vitest でカバレッジを取り、閾値 (lines / functions / statements 90%、branches 85%) を下回ると失敗する。AWS はポートのインメモリ実装 (`@job-scheduler/core/testing`)、DB は PGlite (プロセス内の PostgreSQL) で置き換える |
| e2e            | `pnpm test:e2e`                            | `e2e/`。ビルドしたうえで、下の内訳を実行する。Docker、Terraform と Playwright の Chromium (`pnpm --filter @job-scheduler/e2e exec playwright install chromium`) が必要                                                                                  |
| e2e (開発環境) | `pnpm --filter @job-scheduler/e2e e2e:dev` | 同じブラウザ e2e を `pnpm dev` の環境に対して実行する。起動中ならそれを使い、なければ起動する                                                                                                                                                           |
| Terraform      | `pnpm test:infra`                          | `infra/modules/*/tests/`。`terraform test` をモック provider で実行するので、AWS の認証情報は不要                                                                                                                                                       |

e2e の内訳:
- **browser** (Playwright): `e2e/support/stack.ts` でローカルに次の 2 つを立て、ブラウザからログイン、ディープリンク、権限エラー、セッション失効時の再ログイン、ログアウト、M2M 認可を通しで確認する。
  - Cognito の代わりのモック OIDC プロバイダー
  - CloudFront の代わりのサーバー (`/api/*` を Hono アプリに、それ以外をビルド済みのコンソールに振り分ける)
- **integration / migrations**: Lambda に同梱されるマイグレーションを、Docker の PostgreSQL 16 (Aurora と同じメジャーバージョン) に適用し、制約を確認する。
- **integration / bundles**: Terraform が zip するビルド済み Lambda バンドルを読み込み、ALB / Cognito 形式のイベントで呼び出す。
- **integration / aws-adapters**: AWS アダプター (ポートの AWS 実装) を MiniStack に対して動かす。ユニットテストではインメモリ実装に置き換えている部分。
- **integration / config-sync**: PostgreSQL と、`infra/envs/local` を apply した MiniStack に対して、config-apply / config-plan / reconciler のバンドルと `jobctl` CLI を動かす。

ローカルでは再現できず、カバーしていないもの:
- RDS Data API ドライバーの挙動
- MiniStack と AWS の差 (docs/design.md §2.9 の表)
- 実際の Cognito / Google SAML
- CloudFront / WAF / VPC Origin の挙動

これらはデプロイ後に、実環境で確認する。

スキーマを変えたらマイグレーションを生成する。

```sh
pnpm --filter @job-scheduler/core db:generate --name <change>
```

ローカルの DB だけに当てる場合は `pnpm dev:migrate` を使う。

## 環境の立ち上げ (AWS アカウントごとに 1 回)

1. 管理者が `infra/bootstrap` を apply する。tfstate のバケットと、GitHub Actions 用の OIDC ロールができる。

   ```sh
   cd infra/bootstrap
   terraform init
   terraform apply -var env=dev -var aws_account_id=<account id>
   ```

2. GitHub の environment (`dev` / `stg` / `prd`) を作り、変数 `AWS_DEPLOY_ROLE_ARN` と `TFSTATE_BUCKET` に bootstrap の output を設定する。`stg` と `prd` には required reviewers を付ける。
   - リポジトリの変数 `AWS_CONFIG_PLAN_ROLE_ARN_DEV` / `_STG` / `_PRD` に、output `config_plan_role_arn` を設定する。PR に `jobctl diff` をコメントするのに使う。設定されていない環境は飛ばされる。
3. `infra/envs/<env>/terraform.tfvars` と `config/envs/<env>.yaml` の TODO を埋める (アカウント ID、許可する IP、ドメイン、グループ名など)。
4. デプロイする。`dev` は main への push で自動、`stg` と `prd` は `deploy` ワークフローを手動実行する。デプロイの最後に `config/` が反映される。
5. Google Workspace で SAML アプリを作る。
   - ACS URL と Entity ID には `terraform output saml_sp_settings` の値を入れる。
   - 属性マッピングで、`email` (Primary email) と、グループメンバーシップ (`groups`) を送るようにする。
   - IdP メタデータの XML を `infra/envs/<env>/` に置き、`saml_metadata_file` を設定して再デプロイする。
6. M2M クライアントの資格情報は `terraform output -json m2m_clients` で取り出し、利用側の secret に登録する。
