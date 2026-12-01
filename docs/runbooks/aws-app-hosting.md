# Shared AWS app hosting (ECS on one EC2 host)

One template for experiment apps: containers on a shared ECS-on-EC2 host, each app with its own PostgreSQL on its own encrypted volume, private S3 buckets, task roles and nightly backups, and CloudFront in front. Applying this repository change creates nothing in AWS.

Apps differ only by two things: an `app.json` file kept in the app's repository, and CloudFormation parameters. An app that needs anything else records the exception and its reason in the table at the end of this page.

| File in `ci/aws-app/` | Scope | What it creates |
| --- | --- | --- |
| `host.template.yaml` | per app | one security group rule: CloudFront VPC origin service to the app port |
| `data.template.yaml` | per app | buckets, task and execution roles, log group, data volume, mount step |
| `render.mjs` | per app | the service stack from `app.json`: tasks, service, backup, restore check, schedule |
| `web.template.yaml` | per app | CloudFront, with a private S3 static site or a proxy to the app |
| `local-run.mjs` | proof | the rendered tasks on a plain Docker host |

## app.json

`ci/aws-app/examples/web-api.app.json` is a complete example.

- `name`, `hostPort` (inside the host's port range, unique per host) and `web` are required.
- `database` adds PostgreSQL, the data volume checks, backups and the restore check. Without it the app is containers only.
- `valkey` adds Valkey on a Unix socket at `/run/valkey/valkey.sock`; `persist` keeps its append-only file on the data volume.
- `prepare` is a command run in the app image before the web container starts, for migrations and database roles.
- Environment values may use `${AppUrl}`, `${DocumentsBucket}`, `${AWS::Region}` and any parameter declared under `parameters`.
- `secrets` map an environment variable to a key of the app's one Secrets Manager secret. Literal values are refused.

PostgreSQL listens only on a Unix socket, mounted at `/var/run/postgresql` into the prepare and web containers. Connection strings use `?host=/var/run/postgresql`.

## Host requirements

Check these on the host before the first app. They are read-only checks.

| Requirement | Check |
| --- | --- |
| ECS-optimized x86 or ARM instance, registered in one cluster | `aws ecs list-container-instances` |
| Task IAM roles for bridge networking | `ECS_ENABLE_TASK_IAM_ROLE` is not `false` in `/etc/ecs/ecs.config` |
| Containers cannot reach instance credentials | IMDSv2 required with hop limit 1, and `curl -m 3 http://169.254.169.254/` fails from a bridge container |
| No task uses host networking | a host-network container can read instance metadata |
| SSM agent with permission to run commands | the mount step needs it |
| Memory | the sum of every app's reservations, plus what already runs, leaves headroom |

Containers on one host are not a security boundary against each other. Move sensitive workloads to their own host or to Fargate.

## Deploy one app

Every command takes `--region` and the profile of the account that owns the host.

1. **Secret.** Create one Secrets Manager secret, `<app>/runtime`, holding a JSON object. It needs `OWNER_PASSWORD` for PostgreSQL plus every key `app.json` names. Generate new values; never print them or put them in a file in the repository.
2. **Image.** Build away from the host, push to the app's ECR repository and note the digest. Pin the PostgreSQL (pgvector), Valkey and AWS CLI images by digest too.
3. Reserve a unique host port for the app. The host rule is installed after the web stack creates the VPC origin.

4. **Data stack.** `DeviceName` differs for every app on the host.

   ```powershell
   aws cloudformation deploy --stack-name <app>-data --template-file ci/aws-app/data.template.yaml --capabilities CAPABILITY_IAM --parameter-overrides App=<app> RuntimeSecretArn=<arn> InstanceId=<instance> AvailabilityZone=<az> DeviceName=/dev/sdf DocumentsPrefix=<prefix>
   ```

   The mount step runs through SSM. Check it succeeded before continuing: the service refuses to start PostgreSQL without the volume's marker file.

5. **Web stack**, before the service: the app needs its address. `OriginType` defaults to `none`, which sends nothing to the app. A static site also takes the app's `SpaDocument`, `SpaPathRegex` and `ApiPathPattern`.

   ```powershell
   aws cloudformation deploy --stack-name <app>-web --template-file ci/aws-app/web.template.yaml --parameter-overrides App=<app> Mode=static OriginType=vpc OriginDomain=<instance-private-dns> OriginInstanceArn=<instance-arn> OriginPort=<hostPort>
   ```

   The `DistributionDomain` output is the `AppUrl` below unless a custom domain is already set. After the first VPC origin creates `CloudFront-VPCOrigins-Service-SG`, find its ID in the host VPC and install the rule for this app's port:

   ```powershell
   aws cloudformation deploy --stack-name <app>-host-ingress --template-file ci/aws-app/host.template.yaml --parameter-overrides SecurityGroupId=<host-sg> VpcOriginSecurityGroupId=<vpc-origin-service-sg> AppPort=<hostPort>
   ```

   Remove any pre-existing broad CloudFront prefix-list ingress rule only after confirming no other workload depends on it.

6. **Service stack**. Add every name under `parameters` in `app.json` to the overrides.

   ```powershell
   node ci/aws-app/render.mjs <app-repo>/infra/aws/app.json --out <app>-service.template.json
   ```

   ```powershell
   aws cloudformation deploy --stack-name <app>-service --template-file <app>-service.template.json --capabilities CAPABILITY_IAM --parameter-overrides ClusterName=<cluster> InstanceId=<instance> RuntimeSecretArn=<arn> AppImage=<digest> PostgresImage=<digest> ValkeyImage=<digest> ToolsImage=<digest> AppUrl=https://<origin> DesiredCount=1
   ```

7. **Backup and restore check.** Run the `<app>-backup` task, then the `<app>-restore-check` task, with `aws ecs run-task`; both must exit 0. Then set `BackupScheduleState=ENABLED`.
8. **Site files** (static mode). Upload the built site, including any runtime configuration file it reads, to the `WebBucketName` output and invalidate the distribution.

   ```powershell
   aws s3 sync <built-site> s3://<web-bucket> --delete
   ```

   ```powershell
   aws cloudfront create-invalidation --distribution-id <distribution-id> --paths "/*"
   ```

DNS and certificates change only after the app passes its own checks on the CloudFront domain.

## Ingress

For a VPC origin, the per-app host rule admits the CloudFront VPC origin service security group on that app's port. The origin receives `X-Forwarded-Proto: https` and the viewer Host header.

- `OriginType=vpc` uses a CloudFront VPC origin on the instance, so no certificate or DNS name is needed. AWS documents VPC origins for instances in private subnets; check that it deploys and connects on your host before relying on it.
- `OriginType=public` needs a public DNS name with a trusted certificate and a listener that terminates TLS and checks `X-Origin-Verify`. CloudFront sends the origin hostname as `Host` for public origins so TLS also works on the distribution domain. The template does not create that listener or its ingress rule. A CloudFront prefix-list rule permits requests from other distributions, so the listener must enforce the verification header.

## Restore

The data volume and buckets are retained when a stack is deleted (a failed first create removes them). A retained backups bucket still expires objects after `BackupRetentionDays`, so copy what you need, or remove its lifecycle rule, when tearing an app down. The `restore-check` task proves the newest backup restores into a scratch database without touching the live one.

To rebuild a deleted app, first delete the service stack, run `umount /var/lib/apps/<app>` on the host and delete the data stack. The retained buckets keep their names, so deploy the data stack again with a new `BucketSuffix` (for example `-2`) and copy the old objects over with `aws s3 sync s3://<old-bucket> s3://<new-bucket>`, for backups and documents.

To restore into a clean stack: deploy the data and service stacks and let the service start once, so the database roles exist. Before the app takes traffic, run the `<app>-restore-check` task with a command override on its `restore` container. The entrypoint is `sh -ec`, so the override is a one-element array: `["pg_restore -d <database> --clean --if-exists --exit-on-error /backup/restore.dump"]`. It restores the newest object; override the `fetch` container's command, in the same form, to choose another. Restart the service so the app reconnects. PostgreSQL runs inside the app's task, so it has to be running during a restore.

## Cost

On the existing host, an app adds its data volume (gp3 per GiB-month), one Secrets Manager secret, ECR and S3 storage and CloudWatch log ingestion. CloudFront has a free allowance. Resizing the host is the large step. Price these for the Region before deploying.

## Prove a change

```powershell
node --test ci/aws-app/*.test.mjs
```

`cfn-lint` and `aws cloudformation validate-template` cover the templates. `local-run.mjs` starts a rendered app on a Docker host, with an S3-compatible server for the backup and restore-check tasks.

## Exceptions

| App | Difference | Reason |
| --- | --- | --- |
| none | | |
