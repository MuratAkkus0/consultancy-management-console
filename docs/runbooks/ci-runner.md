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

The repository is **public**. A pull request from a fork always runs on
`ubuntu-latest`, never on the CI Mac, whatever `CI_RUNNER` says (the `runs-on`
expression checks `head.repo.full_name`). Pushes, `workflow_dispatch` and PRs
from branches of this repository need write access, so only they reach the Mac.

`deploy_vps.yml` is not switched: it stays on `ubuntu-latest`.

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
(`postgres:18.4-alpine3.23`, `valkey/valkey:8-alpine`) are multi-arch.

## Install (once, from a machine with `gh` logged in)

```bash
CI_MAC=murat@MacBook-Air-von-Murat.local
ssh "$CI_MAC" 'mkdir -p ~/ci-runner/consultancy'
rsync -a deploy/ci-runner/ "$CI_MAC":ci-runner/consultancy/
TOKEN=$(gh api -X POST repos/MuratAkkus0/consultancy-management-console/actions/runners/registration-token --jq .token)
ssh "$CI_MAC" "RUNNER_TOKEN=$TOKEN ~/ci-runner/consultancy/start.sh"
ssh "$CI_MAC" 'cp ~/ci-runner/consultancy/dev.consultancy.ci-runner.plist ~/Library/LaunchAgents/ && launchctl load ~/Library/LaunchAgents/dev.consultancy.ci-runner.plist'
gh api repos/MuratAkkus0/consultancy-management-console/actions/runners --jq '.runners[] | {name, status}'
gh variable set CI_RUNNER --repo MuratAkkus0/consultancy-management-console --body '["self-hosted","consultancy-ci"]'
```

The token is valid for one hour and is needed only on the first start; the
registration stays in the stack's `config` volume. Never paste the token into
a task or a comment.

## Operate

- Logs: `/tmp/consultancy-ci-runner.log` on the CI Mac, and
  `DOCKER_CONTEXT=colima-ci docker compose -f ~/ci-runner/consultancy/docker-compose.yml logs runner`.
- The Mac must be on, logged in and awake (same as the other runner).
- Restarting the runner while a job runs loses that job (it shows as failed).
- Reset the registration: `docker compose ... down`, delete the
  `consultancy-ci_config` volume, then install again with a new token.
- Remove: unload and delete the LaunchAgent, `docker compose ... down -v`,
  delete `~/ci-runner/consultancy`, remove the runner in GitHub (Settings →
  Actions → Runners), and delete `CI_RUNNER`.
