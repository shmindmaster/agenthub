# Financial governance

The financial authority is the single admission point for spend. Every paid action (GPU, Bedrock, other cloud services) reserves budget in a ledger before it runs. If the ledger cannot prove headroom, the action is denied (fail closed).

Code: `src/financial_authority/`. CLI: `scripts/agenthub-finance.py`. Schema: `registry/financial-policy.schema.json`. Tests: `tests/test_financial_authority.py`.

## Core invariant

For each monthly category, monthly account total, annual account total and optional sub-budget:

```
available = ceiling - incurred - unreported_incurred_estimate
            - outstanding_future_reservations - safety_allowance - unclassified_exposure
```

- Inference is one pool: GPU and Bedrock share one ceiling. `gpu` / `bedrock` are tracked as slices for reporting and the target-share allocator.
- Categories (`inference`, `other_services`) never borrow from each other. Accounts never transfer budget. Unused monthly budget does not roll over.
- Periods are UTC calendar months and years. Restarts and policy updates keep counters. Active leases carry into later periods.
- Admission needs `task_id`, `project` and `account` in the caller scope. Attempts to raise ceilings or override rules are denied.
- Admission is denied when the last reconciliation is older than `max_staleness_seconds`, was never recorded, or the ledger is unreadable.

## Policy schema reference

A YAML or JSON file validated by `registry/financial-policy.schema.json` and by `policy validate`.

| Field | Meaning |
| --- | --- |
| `schema_version` | Always `1`. |
| `currency`, `accounting_timezone`, `display_timezone` | Accounting is UTC; display zone is cosmetic. |
| `monthly_period`, `annual_period` | `calendar_month_utc`, `calendar_year_utc`. |
| `cost_basis` | `gross_before_credits` (credits and refunds excluded from the offset) or `net_after_credits`. |
| `allocation` | `mode` (`flexible`/`fixed`), `primary_metric` (`attributable_cost`), `target_share` (`gpu` + `bedrock` sum to 1.0), optional `max_cost_premium` (default 0.25). |
| `accounts.<name>` | `aws_account_id`, `aws_profile`, `controller_role_arn`, `scoped_agent_role_arn`, `approved_regions`, `monthly_inference_usd`, `monthly_other_services_usd`, `monthly_total_usd` (must equal the two), `annual_total_usd`, optional `safety_allowance_usd`, `max_staleness_seconds`, `sub_budgets`. |
| `budget_rules` | Six fixed invariants: no category borrowing, no cross-account transfer, no monthly rollover, inference includes GPU and Bedrock, no unapproved on-demand GPU fallback, no unapproved external paid fallback. |
| `spot` | `quota_code`, `placement_score_min`, `cooldown_seconds`, `max_warmup_seconds`. |
| `classification_rules` | List of `{match, category, sub_kind}` used to classify billing line items; no match means unclassified. |
| `clients` | Map of client id to `{account}`; every client needs an account with a scoped role. |
| `safety_allowance_usd`, `max_staleness_seconds` | Defaults for all accounts. |

Live mutations (`policy sync`, `audit`) additionally require a 12-digit `aws_account_id` and `controller_role_arn` for every account.

## CLI

```
python scripts/agenthub-finance.py [--policy FILE] [--ledger DB] [--dry-run] [--json] <command>
```

| Command | Purpose |
| --- | --- |
| `audit` | Live-validate the policy and show freshness and row counts. |
| `policy validate [--live]` / `policy sync` | Check invariants / record the validated policy in the ledger history. |
| `spot` | Read-only Spot discovery (AZ ids, quota, live workers); `--dry-run` prints the AWS commands. |
| `inference plan --task task.json` | Rank candidates and atomically admit the winner. |
| `budget status` / `budget reconcile [--backfill-aws]` | Show envelopes / backfill Cost Explorer MTD + prior YTD actuals by `SERVICE` + `INSTANCE_TYPE` (or record an explicit actual with `--account --month --category --actual`). |
| In-cloud reconciliation | `aws_billing.reconcile_account_from_aws(..., ce_query=boto3_ce_query(session=...))` runs the same backfill from role credentials (no CLI profile); `assume_role_session` reaches another account's controller role. The private overlay schedules this every 6 hours. |
| `worker request\|advance\|fail\|observe --state FILE --request-id ID` | Spot worker lifecycle. |
| `benchmark -n N` | Reservation throughput. |
| `diagnose` | Report problems; nonzero when any exist. |
| `dashboard [--out DIR]` | Write `finance-dashboard.json` and `.html` (default `%LOCALAPPDATA%\AgentHub\runtime`). |

Exit codes: `0` success, `1` error, `2` denial or policy violation.

AWS calls remove `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_REGION` from the environment and use `--profile`, so profile-based credentials win over stale static variables.

## Routing

Candidates are filtered by account and region allowlist, data permissions, capabilities, context length, quality and Spot quota headroom. Remaining options are ranked by expected cost per successful task: execution + launch + warmup + storage + transfer + shutdown delay, plus an interruption adjustment for Spot, divided by success probability. Tokens per dollar is the tie-break.

Flexible workloads prefer the class (GPU or Bedrock) that is below its `target_share` of attributable cost, unless that option costs more than `max_cost_premium` above the cheapest. The preference never overrides ceilings, ownership, permissions, quality or capacity. A budget denial moves to the next candidate only if that candidate is in an allowed account and passes its own admission; stale or broken ledger denials stop the plan.

## Operator guides

1. **Add an agent.** Add it under `clients` with an account that has a `scoped_agent_role_arn`. Give it only that role. Run `policy validate` and the client coverage test.
2. **Onboard a model.** Add a candidate with capabilities, context length, data permissions, cost components and success probability. Run `inference plan --dry-run` and confirm it ranks and filters as expected.
3. **Missing capacity.** `inference plan` shows rejections (`spot_quota_headroom`, `region_not_approved`). Run `spot` to check quota and placement. Request a quota increase or add an approved region; do not enable on-demand GPU without an explicit fallback approval.
4. **Budget exhaustion.** Check `budget status`. Wait for the next UTC period or have the budget owner change the policy through review. Never lift a ceiling from the calling agent.
5. **Spot interruption.** Run `worker fail --message <reason>`. The pool enters a cooldown by failure class. Resubmit the task so it passes admission again; do not relaunch in place.
6. **Failed warmup.** Classified `warmup`; the worker moves to `failed` and then `terminated`. Check logs, fix the image or timeout (`spot.max_warmup_seconds`), then request a new worker.
7. **Policy updates.** Edit the file, run `policy validate --live`, then `policy sync`. Counters and leases are kept. A policy that breaks an invariant is refused.
8. **Monthly / annual rollover.** Automatic at 00:00 UTC. New counters open, history stays, active leases carry forward. Run `budget reconcile` early in the new period so freshness is not stale.
9. **Incident response.** Run `diagnose` and `audit`. If spend is unexplained, record it as unclassified (blocks all candidate categories) and classify it after investigation. Stop Spot workers through the state machine. Preserve the ledger file and history.
10. **Rollback.** Revert the policy file in version control and run `policy sync`. Ledger history is append-only (superseded rows are kept); never delete rows. Stop using the admission path only by denying all reservations, not by bypassing it.

## Optional DynamoDB backend

`DynamoLedger` (table `agenthub-finance-ledger` by default) admits a reservation with one `TransactWriteItems` call: a conditional counter update per envelope plus a reservation record guarded by the idempotency key. All envelopes admit or none change. SQLite remains the default for local and test use.
