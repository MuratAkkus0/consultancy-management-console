# Runbook: self-hosted CI runner (CI Mac)

When the GitHub-hosted runner minutes run out, CI (`ci.yml`) and the staging
smoke (`staging-smoke.yml`) run on the CI Mac, a MacBook Air M1 (user `murat`,
mDNS name `MacBook-Air-von-Murat.local`; the IP changes with the network). It
already runs the runner of `content-management-platform` (its
`docs/deploy.md`, "CI runner"): a Colima VM (`ci` profile, Linux ARM64) with
the stack in `~/ci-runner/stack`.

## Which runner a job uses

The repository variable `CI_RUNNER` holds the runner labels as JSON:

| `CI_RUNNER` | Jobs run on |
|---|---|
| `["self-hosted","consultancy-ci"]` | the CI Mac (this runbook) |
| unset | GitHub's hosted `ubuntu-latest` |

```bash
gh variable set CI_RUNNER --repo MuratAkkus0/consultancy-management-console --body '["self-hosted","consultancy-ci"]'
gh variable delete CI_RUNNER --repo MuratAkkus0/consultancy-management-console   # back to hosted
```

`runs-on` only routes jobs; it is **not** a security control. The repository
is public, and for `pull_request` events GitHub runs the workflow file from
the PR itself, so a pull request from a fork can rewrite `runs-on` to
`[self-hosted, consultancy-ci]`. The `head.repo.full_name` check in the
`runs-on` expression only keeps fork PRs on `ubuntu-latest` while the PR leaves
the workflow file alone; it protects nothing against a PR that edits it.

The real controls are:

1. **Fork PR approval policy** (repository Settings → Actions → General →
   "Approval for running fork pull request workflows from contributors"):
   workflows of fork PRs wait for a maintainer's approval. A maintainer must
   read the workflow diff before approving.
2. **Runner-side fork guard**:
   [`deploy/ci-runner/job-started-hook.sh`](../../deploy/ci-runner/job-started-hook.sh)
   runs before every job on this runner (`ACTIONS_RUNNER_HOOK_JOB_STARTED`)
   and fails the job before any step unless the event is `push`,
   `workflow_dispatch`, or a `pull_request` whose head repository is this
   repository. It is mounted read-only from the stack directory on the Mac,
   never from the job's checkout, so a workflow cannot change it. Its tests:
   `bash deploy/ci-runner/test-job-started-hook.sh` (run in the CI
   `shellcheck` job).

`deploy_vps.yml` is not switched: it stays on `ubuntu-latest`.

## Trust model

- **A job is root on the Colima VM.** The job's Docker daemon (dind) runs
  privileged; anything that can run a step can take over the VM.
- **The VM is shared with `studio-ci`.** The runner of
  `content-management-platform` lives in the same Colima `ci` VM, so a
  compromised job here can reach that stack too (and the other way round).
- **The runner is not ephemeral.** The `work`, `cache`, `config` and
  `dind-data` volumes survive between jobs; a malicious job can leave things
  behind for the next one.
- Hence only trusted code may run here: pushes and same-repository PRs (both
  need write access), and `workflow_dispatch`. The two controls above enforce
  that.

**Incident reset** (a job that should not have run did run, or the runner
behaves oddly): unset `CI_RUNNER` (jobs fall back to `ubuntu-latest`), remove
the runner in GitHub (Settings → Actions → Runners), then on the CI Mac
`DOCKER_CONTEXT=colima-ci docker compose -f ~/ci-runner/consultancy/docker-compose.yml down -v`
(drops every volume: registration, checkout, caches, dind images) and install
again with a new registration token. Check the `studio-ci` stack as well,
since it shares the VM; if in doubt, recreate the VM.

## Why a second runner

On a personal account a self-hosted runner is registered to **one**
repository, so `studio-ci-m1` (registered to `content-management-platform`)
cannot take this repository's jobs. [`deploy/ci-runner`](../../deploy/ci-runner)
is a second stack in the same VM: its own runner (`consultancy-ci-m1`, label
`consultancy-ci`) and its own Docker daemon (dind). Each stack's job service
containers (Postgres 5432, Valkey 6379) live in their own network namespace, so
both runners can run jobs at the same time without port clashes. The runner
image is built from `~/ci-runner/stack` (same Dockerfile).

The runner is ARM64 Linux; the hosted runner is x86_64. The images used in CI
(`postgres:18.4-alpine3.23`, `valkey/valkey:8-alpine`) are multi-arch. They
are pinned by the `@sha256:` digest of their multi-arch index, so both
architectures resolve from the same pin. To bump one, take the new index
digest (`docker buildx imagetools inspect <image>:<tag>`, the top "Digest")
and update `ci.yml` and `staging-smoke.yml` together.

## Install (once, from a machine with `gh` logged in)

```bash
CI_MAC=murat@MacBook-Air-von-Murat.local
ssh "$CI_MAC" 'mkdir -p ~/ci-runner/consultancy'
rsync -a deploy/ci-runner/ "$CI_MAC":ci-runner/consultancy/
# The fork guard must be in the stack directory before the runner starts.
ssh "$CI_MAC" 'test -r ~/ci-runner/consultancy/job-started-hook.sh'
TOKEN=$(gh api -X POST repos/MuratAkkus0/consultancy-management-console/actions/runners/registration-token --jq .token)
ssh "$CI_MAC" "RUNNER_TOKEN=$TOKEN ~/ci-runner/consultancy/start.sh"
ssh "$CI_MAC" 'cp ~/ci-runner/consultancy/dev.consultancy.ci-runner.plist ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/dev.consultancy.ci-runner.plist'
gh api repos/MuratAkkus0/consultancy-management-console/actions/runners --jq '.runners[] | {name, status}'
# The hook is mounted read-only and configured in the runner:
ssh "$CI_MAC" 'DOCKER_CONTEXT=colima-ci docker compose -f ~/ci-runner/consultancy/docker-compose.yml exec -T runner sh -c "printenv ACTIONS_RUNNER_HOOK_JOB_STARTED && test -r /opt/runner-hooks/job-started-hook.sh && ! test -w /opt/runner-hooks/job-started-hook.sh && echo hook-ok"'
gh variable set CI_RUNNER --repo MuratAkkus0/consultancy-management-console --body '["self-hosted","consultancy-ci"]'
```

Before setting `CI_RUNNER`, make sure the fork PR approval policy (see
"Which runner a job uses") is set.

To update an existing install (for example a new version of the hook):
`rsync` the directory again and run `~/ci-runner/consultancy/start.sh`;
`docker compose up -d` recreates the runner when its configuration changed.
Then rerun the `hook-ok` check above.

The token is valid for one hour and is needed only on the first start; the
registration stays in the stack's `config` volume. Never paste the token into
a task or a comment.

## Operate

- Logs: `/tmp/consultancy-ci-runner.log` on the CI Mac, and
  `DOCKER_CONTEXT=colima-ci docker compose -f ~/ci-runner/consultancy/docker-compose.yml logs runner`.
- The Mac must be on, logged in and awake (same as the other runner).
- Restarting the runner while a job runs loses that job (it shows as failed).
- A job that fails at "Set up runner" with `job-started-hook: refusing job`
  was refused by the fork guard (see "Which runner a job uses"). That is the
  intended outcome for fork PRs and other events.
- Reset the registration: `docker compose ... down`, delete the
  `consultancy-ci_config` volume, then install again with a new token.
- Remove: unload and delete the LaunchAgent, `docker compose ... down -v`,
  delete `~/ci-runner/consultancy`, remove the runner in GitHub (Settings →
  Actions → Runners), and delete `CI_RUNNER`.
