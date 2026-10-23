# job-scheduler

社内向けのジョブスケジューラー。EventBridge Scheduler + Step Functions で、Lambda / ECS Fargate のジョブを実行する。設計は [docs/design.md](docs/design.md) を参照。

## 構成

```
apps/api        Hono API (Internal ALB → Lambda)
apps/web        React コンソール (S3 + CloudFront)
apps/workers    Cognito トリガー、DB マイグレーションなどの Lambda
packages/core   共有ドメインロジック、Drizzle スキーマ、マイグレーション
infra/          Terraform (bootstrap / modules / envs/{dev,stg,prd})
```

## 開発

ツールのバージョンは [mise](https://mise.jdx.dev/) で固定している。

```sh
mise install
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build      # Lambda の bundle (apps/*/dist) とコンソールのビルド
```

### テスト

| 種類      | コマンド          | 内容                                                                                                                                                         |
| --------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ユニット  | `pnpm test`       | 各パッケージの `test/` に置く。Vitest でカバレッジを取り、閾値 (lines / functions / statements 90%、branches 85%) を下回ると失敗する                         |
| e2e       | `pnpm test:e2e`   | `e2e/`。ビルドしたうえで、次の 3 つを実行する。Docker と Playwright の Chromium (`pnpm --filter @job-scheduler/e2e exec playwright install chromium`) が必要 |
| Terraform | `pnpm test:infra` | `infra/modules/*/tests/`。`terraform test` をモック provider で実行するので、AWS の認証情報は不要                                                            |

e2e の内訳:
- **browser** (Playwright): `e2e/support/stack.ts` でローカルに次の 2 つを立て、ブラウザからログイン、ディープリンク、権限エラー、ログアウト、M2M 認可を通しで確認する。
  - Cognito の代わりのモック OIDC プロバイダー
  - CloudFront の代わりのサーバー (`/api/*` を Hono アプリに、それ以外をビルド済みのコンソールに振り分ける)
- **integration / migrations**: Lambda に同梱されるマイグレーションを、Docker の PostgreSQL 16 (Aurora と同じメジャーバージョン) に適用し、制約を確認する。
- **integration / bundles**: Terraform が zip するビルド済み Lambda バンドルを読み込み、ALB / Cognito 形式のイベントで呼び出す。

ローカルでは再現できず、カバーしていないもの:
- RDS Data API ドライバーの挙動
- 実際の Cognito / Google SAML
- CloudFront / WAF / VPC Origin の挙動

これらはデプロイ後に、実環境で確認する。

スキーマを変えたらマイグレーションを生成する。

```sh
pnpm --filter @job-scheduler/core db:generate --name <change>
```

コンソールをローカルで動かすときは、デプロイ済み環境の API に proxy する。`apps/web/public/config.json` には `config.example.json` を元に、その環境の値を入れておく。

```sh
API_ORIGIN=https://<console domain> pnpm --filter @job-scheduler/web dev
```

## 環境の立ち上げ (AWS アカウントごとに 1 回)

1. 管理者が `infra/bootstrap` を apply する。tfstate のバケットと、GitHub Actions 用の OIDC ロールができる。

   ```sh
   cd infra/bootstrap
   terraform init
   terraform apply -var env=dev -var aws_account_id=<account id>
   ```

2. GitHub の environment (`dev` / `stg` / `prd`) を作り、変数 `AWS_DEPLOY_ROLE_ARN` と `TFSTATE_BUCKET` に bootstrap の output を設定する。`stg` と `prd` には required reviewers を付ける。
3. `infra/envs/<env>/terraform.tfvars` の TODO を埋める (アカウント ID、許可する IP、ドメイン、グループ名など)。
4. デプロイする。`dev` は main への push で自動、`stg` と `prd` は `deploy` ワークフローを手動実行する。
5. Google Workspace で SAML アプリを作る。
   - ACS URL と Entity ID には `terraform output saml_sp_settings` の値を入れる。
   - 属性マッピングで、`email` (Primary email) と、グループメンバーシップ (`groups`) を送るようにする。
   - IdP メタデータの XML を `infra/envs/<env>/` に置き、`saml_metadata_file` を設定して再デプロイする。
6. M2M クライアントの資格情報は `terraform output -json m2m_clients` で取り出し、利用側の secret に登録する。
