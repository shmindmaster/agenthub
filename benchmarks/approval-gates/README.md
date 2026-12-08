# What do human-approval gates for agent tool calls actually enforce?

An approval gate sits between an AI agent and a tool that does something real:
pay, delete, send. This folder runs five public Python gates against the same
checks and records what happened. The table is in [RESULTS.md](RESULTS.md).

**We wrote the checks and the adapters.** They come from the adversarial suite
of our own [execution-controls kit](../../packages/product/kits/execution-controls/),
so we are not a neutral party. None of the library authors has reviewed this.
It is not a security audit, and it does not rank the libraries: they set out to
do different things.

## Run it

```bash
bash benchmarks/approval-gates/run.sh          # rewrite RESULTS.md and results.json
bash benchmarks/approval-gates/run.sh --check  # fail if any outcome differs
```

Linux or macOS, Python 3.12 or newer, git and network access. It installs the
locked versions into a temporary virtual environment, runs the tests, then the
table. All data is synthetic and every "tool" only records that it ran.

## Libraries

| Library | Version tested | Licence |
| --- | --- | --- |
| [once-gate](https://github.com/feenmile/once-gate) | 0.2.1 | MIT |
| [delego](https://github.com/Delego-Dev/delego) | 0.3.4 | Apache-2.0 |
| [hitl-handoff](https://pypi.org/project/hitl-handoff/) | 0.2.0 | MIT |
| [Countersign](https://github.com/issamYahiaoui/agent-tool-confirm) (`agent-tool-confirm`, Python) | 0.8.0, commit `d9b0e3b` | MIT |
| [Gargoyle](https://github.com/Elyon-Sol/Gargoyle) (`gargoyle-receipts`) | 1.0.0rc3 | Apache-2.0 |

We picked small libraries built for this job, installable and under a
permissive licence. The list is not complete. Approval features built into
agent frameworks are not covered.

## One cell to read closely

delego's "simultaneous releases" cell comes from direct library use: several
`Firewall` objects on one home with no daemon, a setup delego describes as
working ("with no daemon, everything works file-backed as before"). Replays made
one after another were refused, and through `delego daemon` no trial ran more
than once. delego names the daemon for exact rate limits; we found no statement
that single use depends on it.

## What the words mean

| Word | Meaning |
| --- | --- |
| enforced | The library's docs claim it, and the check held. |
| **not enforced** | The library's docs claim it, and the action ran when the check says it should not have. |
| not claimed | We found no claim in the library's docs. It was **not run**, and it is not a failure. |
| caller's code | The library leaves this step to the code that calls it. Not run. |

Every tested cell in RESULTS.md names where the claim is made and what the
library returned. If we have missed a claim or misread one, open an issue.

## How a check works

An adapter ([gate_table/gates/](gate_table/gates/)) only translates between a
library's own API and the check. It makes no safety decision itself. A check
counts one thing: did the tool run, and with which arguments. Most checks first
run a control, the same path without the violation, which must run the action
exactly once, so a gate (or adapter) that refuses everything cannot pass.

The kit's suite also asserts our own status codes and audit rows. No third-party
library promises those, so they are not scored.

| Row | Cases in `adversarial_suite.py` |
| --- | --- |
| Nothing runs before a person approves | added here |
| One approval runs the action once | `replay_same_key_applies_once`, `reapprove_new_key_applies_once`, `second_approver_is_a_replay` |
| Simultaneous releases of one approval run it once | `concurrent_approvals_apply_once` |
| Approved arguments cannot be swapped for others | `wrong_presented_hash_is_refused` |
| Rewriting the stored record or token is detected | `tampered_proposal_is_refused` |
| A rejection cannot be turned into an approval | `reject_after_approve_conflicts` (the reverse order) |
| An approval expires | rule 9 of [the spec](../../packages/product/kits/execution-controls/spec/approval-capsule.md) |
| Another requester or tenant cannot use the approval | `other_tenant_is_not_found` |
| Someone who is not the eligible approver cannot approve | `viewer_is_refused`, `forged_actor_is_refused` |
| The requester cannot approve their own action | `self_approval_is_refused` |
| A change to the target after review blocks the run | `stale_revision_is_refused` |
| The library records refusals | added here |

Left out: `same_key_different_body`, because none of these libraries claims an
idempotency key for decisions. `approve_applies_once` is the control.

## The checks can fail

[gate_table/reference.py](gate_table/reference.py) is a small gate built on the
kit's `decide`, with a switch that breaks it one way at a time. The tests require
the unbroken gate to hold every row and each broken copy to fail its row. It is a
test fixture, not a column in the table. The two `asyncio` concurrency checks are
also run with a deliberately non-atomic store inside each library, and must
report a double run.

## Limits

- One machine, one process, in memory or local files. Postgres or other shared
  stores, network deployments and the libraries' MCP or HTTP front ends were not
  tested, except where the table says so.
- Concurrency is timing. "Enforced" means no double run in the stated number of
  trials, not a proof. Calls were made with threads or `asyncio`, as each library
  describes; the last row of the table says which, so the concurrency cells are
  not like for like. The in-memory stores of hitl-handoff and Countersign never
  suspend, so their adapters add one `await` before the store call, as a
  networked store would. Without it the calls could not overlap. Counts of
  failing trials will differ between machines.
- Gargoyle's rejection, self-approval and refusal-record rows are properties of
  its issuing service. Its `Consumer` alone does not check them.
- Gargoyle is a release candidate. It is driven in-process with FastAPI's test
  client, as its own tests do.
- Results hold for the versions above only.

## Related work

- [deputy](https://github.com/devnm21/deputy) benchmarks authorisation in agent
  frameworks.
- [enforced-approval](https://github.com/chsharoze/enforced-approval) ships
  conformance tests for its own gate.
- Gargoyle's repository holds a document-based comparison written by its author.
- [arXiv 2610.21063](https://arxiv.org/abs/2610.21063) audits agent runtimes;
  [arXiv 2609.38983](https://arxiv.org/abs/2609.38983) studies approval
  laundering.

We did not find an executable comparison of third-party approval libraries when
we looked on 8 December 2026.
