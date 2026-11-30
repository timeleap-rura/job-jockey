# デプロイ

[English](deployment.md) | 日本語

job-jockey を自分の AWS アカウントにデプロイする手順。このリポジトリには、特定の組織の値 (アカウント ID、IP、ドメイン、グループ名、ジョブの定義など) を置かない。それらは別の運用リポジトリに置き、運用リポジトリはこのリポジトリを submodule として持って GitHub Actions からデプロイする。運用リポジトリのひな形は [examples/ops-repo](../examples/ops-repo)。

## 全体像

```
job-jockey/                 このリポジトリ (submodule。コミットを固定し、上げるときは PR にする)
infra/envs/<env>/           環境 (dev / stg / prd) ごとの root module
  main.tf                   infra/envs/example/main.tf をコピーし、module の source を
                            ../../../job-jockey/infra/modules/stack にしたもの
  terraform.tfvars          infra/envs/example/terraform.tfvars.example を埋めたもの
  .terraform.lock.hcl
  google-saml-metadata.xml  Google Workspace の SAML アプリの IdP メタデータ (手順 7)
config/                     ジョブ / パイプライン / 通知先 / 環境の定義 (docs/config.md)
.github/
  actions/setup/            submodule を checkout し、そのツールと依存を入れる
  workflows/
    ci.yml                  PR と main で config/ と Terraform の root を検証する
    config.yml              config/ を変える PR に jojo diff をコメントする
    deploy.yml              job-jockey/ をビルドし、Terraform の apply、マイグレーション、config/ の反映、コンソールのアップロードを行う
```

デプロイは次の順に進む (`deploy.yml`)。

1. `pnpm -C job-jockey build` で Lambda の bundle (`job-jockey/apps/*/dist`。Terraform が zip にする) とコンソールをビルドする。
2. `infra/envs/<env>` を `terraform apply` する。state は `infra/bootstrap` が作ったバケットの `job-jockey/<env>/terraform.tfstate`。
3. `migrate` Lambda (output `migrate_function_name`) が DB のマイグレーションを適用する。
4. `jojo apply` が `config/` を `config-apply` Lambda (output `config_apply_function_name`) に送る。
5. コンソール (`job-jockey/apps/web/dist`) をバケット `console_bucket` にアップロードし、CloudFront のディストリビューション `distribution_id` で `index.html` を invalidate する。このバケットの `config.json` は Terraform が書くので、アップロードで上書きも削除もしてはいけない。

その環境の前回の成功したデプロイから `config/` しか変わっていなければ、`job-jockey/scripts/deploy-scope.sh` が 1〜3 と 5 を飛ばす。submodule を上げたときは全体をデプロイする。

## 前提

- 環境ごとの AWS アカウント (複数の環境で共有してもよい) と、`infra/bootstrap` のためにそこで IAM ロールとポリシーを作れる管理者。
- Aurora DSQL が使えるリージョン (AWS のリージョン別サービス一覧で確かめる)。すべてそのリージョンに作られる。例外は CloudFront の WAF と証明書 (常に us-east-1) と、Amazon Q Developer in chat applications の Slack チャンネル設定 (API がある us-west-2。設定そのものはグローバル)。
- 運用リポジトリにする GitHub リポジトリ。environment、変数、secret を作れること。
- SAML アプリを作れる Google Workspace の管理者 (コンソールのログイン用)。
- 作業する人の手元に [mise](https://mise.jdx.dev/) (このリポジトリの `mise.toml` から Node.js、pnpm、Terraform を入れる)、そのアカウントの管理者の資格情報を設定した AWS CLI、`git`。手順 1 と 2 では `gh` があると楽。

## 1. 運用リポジトリを作る

```sh
git init <運用リポジトリ> && cd <運用リポジトリ>
git submodule add <このリポジトリの URL> job-jockey
(cd job-jockey && mise install)
pnpm -C job-jockey install

# ワークフロー、setup アクション、.gitignore、環境ファイル
cp -R job-jockey/examples/ops-repo/. .

# 環境ごとの root module
mkdir -p infra/envs/dev
cp job-jockey/infra/envs/example/main.tf infra/envs/dev/
cp job-jockey/infra/envs/example/terraform.tfvars.example infra/envs/dev/terraform.tfvars
```

- `infra/envs/dev/main.tf` の module の source を `"../../../job-jockey/infra/modules/stack"` にする (その上のコメントにも書いてある)。`main.tf` はすべての環境で同じにし (`ci.yml` が確かめる)、違いは `terraform.tfvars` に書く。
- `infra/envs/dev/terraform.tfvars` の TODO を埋める (リージョン、アカウント ID、許可する IP、ドメイン、グループ名、アラームの宛先など)。
  - `region` は `infra/bootstrap` を apply するリージョン。
  - `cognito_domain_prefix` は、そのリージョンで全 AWS アカウントを通して使われていないものにする (`<prefix>.auth.<region>.amazoncognito.com` になる)。
  - `saml_metadata_file` は手順 7 まで設定しない。
  - 独自ドメインは、そのドメインの Route 53 ホストゾーンが同じアカウントにあれば `domain_name` と `route53_zone_id` を書く。us-east-1 の ACM 証明書 (DNS 検証) と、CloudFront に向くレコードが作られる。ゾーンが別のアカウントにある場合は、us-east-1 の証明書を `acm_certificate_arn` に渡し、レコードは手で作る。
- `config/envs/dev.yaml` を埋める。`AWS_REGION` と `AWS_ACCOUNT_ID` は `terraform.tfvars` と同じ値。ほかの環境は `stg.yaml` / `prd.yaml` にコピーする (`metadata.name` も変える)。
- retention のジョブ (古い実行履歴をアーカイブして消す。docs/config.md) を書き出す。これがないと `jojo diff` / `jojo apply` がエラーになる。

  ```sh
  pnpm -C job-jockey jojo init --config-dir ../config      # config/jobs/job-jockey-retention.yaml を書き出す
  pnpm -C job-jockey jojo validate --config-dir ../config
  ```

- `terraform -chdir=infra/envs/dev init -backend=false` で `.terraform.lock.hcl` ができる。ほかのファイルと一緒にコミットする。
- ワークフローは submodule のリポジトリを固定したコミットで checkout する。そのリポジトリが private なら、デフォルトのトークンでは読めないので、そこに読み取り専用の deploy key を作り、秘密鍵を運用リポジトリの secret `JOB_JOCKEY_DEPLOY_KEY` にする (public なら secret は設定しない)。

  ```sh
  ssh-keygen -t ed25519 -N "" -C job-jockey-deploy -f key
  gh repo deploy-key add key.pub -R <owner>/<このリポジトリ> -t <運用リポジトリ>
  gh secret set JOB_JOCKEY_DEPLOY_KEY -R <owner>/<運用リポジトリ> < key
  rm key key.pub
  ```

## 2. infra/bootstrap を apply する (AWS アカウントごとに 1 回)

管理者が `infra/bootstrap` を apply する。tfstate のバケット (`job-jockey-tfstate-<account id>`)、運用リポジトリの GitHub Actions が OIDC で引き受けるロール (デプロイ用と、PR の `jojo diff` 用)、スタックの IAM ロールに付ける permissions boundary (`job-jockey-workload-boundary`) ができる。deploy 用のロールはスタックが使うサービスに限られ、IAM ロールはその boundary 付きで `/job-jockey/` の下にしか作れないので、`infra/envs/<env>` はそれを `permissions_boundary` として渡す (`infra/envs/example` に書いてある)。

```sh
cd job-jockey/infra/bootstrap
terraform init
terraform workspace new <account id>    # アカウントごとに state を分ける (下記)
terraform apply -var region=<region> -var 'envs=["dev"]' -var aws_account_id=<account id> \
  -var github_repository=<owner>/<運用リポジトリ>
```

- 1 つのアカウントに複数の環境を置く場合は、`envs` にすべて並べて 1 回だけ apply する (例: `-var 'envs=["stg","prd"]'`)。各環境の tfstate は同じバケットの `job-jockey/<env>/terraform.tfstate` に分かれる。
- アカウントに GitHub Actions の OIDC プロバイダがすでにある場合 (`EntityAlreadyExists`) は、`-var use_existing_github_oidc_provider=true` を付けてそれを使う。
- 運用リポジトリの OIDC の `sub` が不変 (immutable) 形式の場合は、`gh api repos/<owner>/<運用リポジトリ>/actions/oidc/customization/sub` の `sub_claim_prefix` を `-var github_subject_prefix=...` に渡す。渡さないと deploy で `Not authorized to perform sts:AssumeRoleWithWebIdentity` になる。
- `region` の既定値は `ap-northeast-1`。`terraform.tfvars` の `region` と同じリージョンを渡す。

**`infra/bootstrap` の state はローカルにある。** apply したディレクトリの `terraform.tfstate` (workspace を使うと `terraform.tfstate.d/<workspace>/`) で、git には入らない。これらのリソースの唯一の記録なので、次のようにする。
- アカウントごとに state を分ける。1 つ目のアカウントの state のまま 2 つ目のアカウントに apply すると、そのリソースを作り直そうとする (`allowed_account_ids` で止まるが、その state は使えなくなる)。上のようにアカウントごとに workspace を作るか、ディレクトリを別にコピーする。
- 管理者だけが読める、失われない場所 (暗号化した共有ストレージなど) に state を保管し、次に apply する前に戻す。submodule の作業ツリーに置いたままでは足りない。clone し直すと消える。
- 失ったら、apply する前にリソース (バケット、ロール `job-jockey-deploy` と `job-jockey-config-plan`、ポリシー `job-jockey-deploy` と `job-jockey/job-jockey-workload-boundary`、OIDC プロバイダ) を `terraform import` し直す。

## 3. GitHub を設定する

運用リポジトリで次を行う。

1. environment `dev` / `stg` / `prd` を作る。`stg` と `prd` には required reviewers を付ける。`deploy.yml` はこれらを手動実行と承認の後にだけデプロイする。
2. `infra/bootstrap` の output (`terraform output`) から変数を設定する。

   | 変数 | 置き場所 | 値 |
   | ---- | -------- | -- |
   | `AWS_DEPLOY_ROLE_ARN` | 各 environment | `deploy_role_arn` |
   | `TFSTATE_BUCKET` | 各 environment | `tfstate_bucket` |
   | `AWS_REGION` | リポジトリ | `region` |
   | `AWS_CONFIG_PLAN_ROLE_ARN_DEV` / `_STG` / `_PRD` | リポジトリ | 各環境のアカウントの `config_plan_role_arn`。設定されていない環境は `config.yml` が飛ばす |

   ひな形はすべての環境を 1 つのリージョンにデプロイする。別のリージョンにある環境は、その environment にも `AWS_REGION` を設定する。`deploy.yml` はそちらを使うが、`config.yml` はリポジトリの値を使ったままになる。
3. submodule のリポジトリが private なら、secret `JOB_JOCKEY_DEPLOY_KEY` を設定する (手順 1)。
4. ワークフローのファイル名 `deploy.yml` と `run-name` (`deploy <env>`) は変えない。`deploy-scope.sh` はこれで環境の前回の成功したデプロイを探す。

## 4. 初回のデプロイの前に

各環境のアカウントとリージョンで、次を手で用意する。Terraform は作らず、deploy 用のロールにも作れない。

- **ジョブの通知用の Slack webhook**: `config/notifications/` の NotificationDestination ごとに、Secrets Manager の secret (`webhookSecret` の名前。`job-jockey/` で始める) を webhook URL を値にして作る。足りないと `jojo diff` / `jojo apply` がエラーになる。webhook URL はコミットしない。

  ```sh
  aws secretsmanager create-secret --region <region> --name job-jockey/slack/<name> --secret-string '<webhook URL>'
  ```

- **アラーム用の Slack チャンネル** (`alarm_slack_channels` を使う場合のみ): Amazon Q Developer in chat applications のコンソールで Slack ワークスペースを一度だけ認可し (これで `team_id` がわかる)、各チャンネルに `@Amazon Q` を招待する。
- **ジョブの Lambda / Task Definition**: `config/jobs/` の対象が存在し、タグ `job-jockey:managed=true` が付いていること (docs/adding-a-job.md)。最初は retention のジョブだけで始め、残りは後から足してもよい。

## 5. デプロイする

main に push すると、`deploy.yml` が `dev` をデプロイする。`stg` と `prd` は `deploy` ワークフローを手動実行して環境を選ぶ。step summary に `jojo apply` の結果とコンソールの URL が出る。

初回のデプロイの後:
- `alarm_emails` の各アドレスに、AWS Notifications から購読の確認メールが届く。確認するまでアラームはそこに届かない。
- まだ誰もコンソールにログインできない。手順 7 までユーザープールに IdP がないため。M2M クライアントはもう使える。

## 6. output を読む

手順 7 と 8 では `infra/envs/<env>` の output を使う。そのアカウントの資格情報で読む。

```sh
terraform -chdir=infra/envs/dev init -backend-config=region=<region> \
  -backend-config=bucket=<tfstate_bucket> -backend-config=key=job-jockey/dev/terraform.tfstate
terraform -chdir=infra/envs/dev output saml_sp_settings
terraform -chdir=infra/envs/dev output -json m2m_clients
```

## 7. Google Workspace とつなぐ

1. Google Workspace で SAML アプリを作る。
   - ACS URL と Entity ID には `saml_sp_settings` の値を入れる。
   - 属性マッピングで、`email` (Primary email) と、グループメンバーシップ (`groups`) を送るようにする。`terraform.tfvars` の `role_group_mapping` のグループを含める。
   - 使う人に対してアプリをオンにする。
2. IdP メタデータの XML をダウンロードして `infra/envs/<env>/` に置き (例: `google-saml-metadata.xml`)、`terraform.tfvars` の `saml_metadata_file` を設定して、もう一度デプロイする。

グループが `role_group_mapping` のどのロールにも当たらない人は、ログインはできるが API はすべて 403 になる。

## 8. M2M の資格情報を渡す

`m2m_clients` には、`terraform.tfvars` の `m2m_clients` の各クライアントのクライアント ID とシークレットが入っている。利用側の secret に登録する。クライアントは `https://<cognito_domain_prefix>.auth.<region>.amazoncognito.com/oauth2/token` から `grant_type=client_credentials` とスコープ `job-jockey/read` / `job-jockey/execute` でアクセストークンを取り、`allowed_cidrs` の IP から `<コンソールの URL>/api/v1/...` を呼ぶ (それ以外は WAF が止める)。README の「ローカル開発環境」の例と同じ。API は [packages/proto/doc/api.md](../packages/proto/doc/api.md) にある。

## job-jockey を上げる

submodule のコミットを上げる PR を出す。マージすると `dev` に全体がデプロイされる。

リリースには `vX.Y.Z` のタグが付く ([CHANGELOG.md](../CHANGELOG.md) と GitHub Releases を参照)。submodule はリリースタグに合わせる:

```sh
git -C job-jockey fetch --tags origin
git -C job-jockey checkout vX.Y.Z
git add job-jockey
```

未リリースの変更を取り込むときは、タグの代わりに `origin/main` をチェックアウトする。

`infra/envs/example/main.tf` が変わっていたら、同じ変更を `infra/envs/<env>/main.tf` に入れる (違うのは module の source だけ)。`examples/ops-repo` も自分のワークフローと見比べる。
