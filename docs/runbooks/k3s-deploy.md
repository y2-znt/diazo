# Runbook: the k3s instance on the VPS

How to deploy, check, roll back and repair the owner's Diazo instance. Read by Bryan and by agents operating it, often under time pressure.
Status: first deploy last run 2026-11-12, update and both ways between one and two processes last run 2026-12-22, passed. Updated 2026-12-22

Every command block ends with an `# Expect:` line. A result that differs means stop and go to Troubleshooting. Commands marked `# DESTRUCTIVE: ask Bryan first` are never run unprompted. Secret names only, never values.

## Purpose

- Runs: the owner's Diazo server and its Postgres, for Bryan and his agents. Users: Bryan; agents connected to its `/mcp`.
- Open this when: the first deploy on a new host, after a push to `staging` that should be tested, or when the instance stops answering.

## Architecture

`client → tailnet → tailscale serve :8850 (on the host) → svc/doop ClusterIP :4400 → deploy/doop → postgres-0`

`deploy/doop-worker → svc/doop :4400 and postgres-0`: the Diazo Agent's model loop, in a process of its own ([runs.md](../runs.md#modes)). It has no port and no volume.

- Manifests: `deploy/k3s/namespace.yaml`, `postgres.yaml`, `doop.yaml` (image `ghcr.io/bryann2k/diazo:staging`, `imagePullPolicy: Always`, `DOOP_INSTALL=kubernetes`, `DOOP_UPDATE_BRANCH=staging`, `DOOP_AGENT_RUNNER=separate`, volume `doop-data` 5 Gi for `/app/data`, memory limit 2 Gi), `worker.yaml` (same image, memory limit 1 Gi). CPU kept for them when the machine is busy: 500m for the web server, 250m for the worker, 250m for Postgres, with no limit.
- URL (tailnet only): `https://$HOST:8850`, MCP at `/mcp`. `HOST` is the host's full name on the tailnet.
- No ingress, no cloudflared, no Funnel ([ADR 0004](../adr/0004-expose-the-instance-over-tailscale-only.md)).

## Dependencies

| Depends on                             | Why                         | If it is down                                      |
| -------------------------------------- | --------------------------- | -------------------------------------------------- |
| `postgres-0` in ns `doop`              | all canvas and account data | the server fails its boot migrations and exits     |
| `deploy/doop-worker` in ns `doop`      | the agent's work            | asks and cards wait in the queue; the canvas works |
| GHCR `ghcr.io/bryann2k/diazo` (public) | the image                   | a restart cannot pull; the running pod keeps going |
| Tailscale on the host                  | the only way in             | the instance is unreachable, but keeps running     |

## Access

```sh
tailscale status
# Expect: the host listed, not "offline"
HOST=diazo.example.ts.net # the host's full name on the tailnet
kubectl -n doop get pods
# Expect: postgres-0, doop-… and doop-worker-… Running, READY 1/1
```

- Secret `doop-secrets` in ns `doop`, keys `POSTGRES_PASSWORD`, `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `SIGNUP_EMAIL_DOMAINS`. It lives in the cluster only.

## Deploy

### First deploy on a host

```sh
df -h /
# Expect: at least 3 GB free
kubectl apply -f deploy/k3s/namespace.yaml
# Expect: namespace/doop created
DB_PASS=$(openssl rand -hex 16)
kubectl -n doop create secret generic doop-secrets \
  --from-literal=POSTGRES_PASSWORD="$DB_PASS" \
  --from-literal=DATABASE_URL="postgres://doop:$DB_PASS@postgres.doop.svc.cluster.local:5432/doop" \
  --from-literal=BETTER_AUTH_SECRET="$(openssl rand -hex 32)" \
  --from-literal=BETTER_AUTH_URL="https://$HOST:8850" \
  --from-literal=SIGNUP_EMAIL_DOMAINS=""
# Expect: secret/doop-secrets created. Signup is open: restrict SIGNUP_EMAIL_DOMAINS after the first account.
kubectl apply -f deploy/k3s/postgres.yaml -f deploy/k3s/doop.yaml
kubectl -n doop rollout status deploy/doop
# Expect: deployment "doop" successfully rolled out
kubectl apply -f deploy/k3s/worker.yaml && kubectl -n doop rollout status deploy/doop-worker
# Expect: deployment "doop-worker" successfully rolled out
tailscale serve --bg --https=8850 http://$(kubectl -n doop get svc doop -o jsonpath='{.spec.clusterIP}'):4400
# Expect: Serve started, tailnet only
```

### Update to the newest `staging` image

A push to `staging` builds `:staging` through `docker.yml`. The instance's admins see "Update available" once that build succeeds.

```sh
kubectl -n doop rollout restart deploy/doop && kubectl -n doop rollout status deploy/doop
# Expect: deployment "doop" successfully rolled out. An ask or a card at work goes on meanwhile.
kubectl -n doop rollout restart deploy/doop-worker && kubectl -n doop rollout status deploy/doop-worker
# Expect: deployment "doop-worker" successfully rolled out
```

The web server goes first: it applies the migrations. A comment the agent is working on fails when either side restarts, with a Retry.

### Go back to one process

The agent then runs inside the web server again, as in a default install. Nothing that waits is lost.

```sh
kubectl -n doop scale deploy/doop-worker --replicas=0
# Expect: deployment.apps/doop-worker scaled
kubectl -n doop set env deploy/doop DOOP_AGENT_RUNNER=inline && kubectl -n doop rollout status deploy/doop
# Expect: deployment "doop" successfully rolled out, and /healthz says "mode":"inline"
```

To switch the worker on again: `kubectl apply -f deploy/k3s/doop.yaml`, wait for the rollout, then `kubectl apply -f deploy/k3s/worker.yaml`.

## Validation

```sh
curl -sk https://$HOST:8850/healthz
# Expect: 200, with "runner":{"mode":"separate",...,"draining":false,"onWorkers":0}; onWorkers counts the runs at work
kubectl -n doop logs deploy/doop-worker | grep '\[worker\] up'
# Expect: [worker] up: runner:worker:…, 2 slot(s), web process at http://doop:4400
curl -sk -o /dev/null -w '%{http_code}\n' https://$HOST:8850/mcp
# Expect: 405 (the MCP endpoint answers POST only)
curl -sk https://$HOST:8850/api/version
# Expect: the commit of the image just pulled
```

## Rollback

1. Revert the bad commit on `staging` through a pull request, wait for `docker.yml`, then run the update above. Expect: `/api/version` names the previous good commit.
2. Pin a known image instead: set `image: ghcr.io/bryann2k/diazo:sha-<short>` in `deploy/k3s/doop.yaml` and `kubectl apply -f deploy/k3s/doop.yaml`. Expect: the rollout completes on that tag.
3. A bad migration that changed data needs a database restore. `# DESTRUCTIVE: ask Bryan first`

## Troubleshooting

### The pod cannot pull the image (`ErrImagePull`)

- Check: `kubectl -n doop describe pod -l app=doop | grep -i pull`. Expect: no `unauthorized`.
- Cause seen on the first deploy: the GHCR package was still private (GHCR's default). Fix: make `ghcr.io/bryann2k/diazo` public in the package settings. Fallback, import the image by hand:

```sh
docker build --platform linux/amd64 -t ghcr.io/bryann2k/diazo:staging .
docker save ghcr.io/bryann2k/diazo:staging | gzip > diazo-image.tar.gz
scp diazo-image.tar.gz <vps>:/tmp/
ssh <vps> 'sudo k3s ctr -n k8s.io images import /tmp/diazo-image.tar.gz'
# Expect: the image listed by `sudo k3s ctr -n k8s.io images ls | grep diazo`
```

### The pod restarts with OOMKilled during library curation

- Check: `kubectl -n doop get pod -l app=doop -o jsonpath='{.items[0].status.containerStatuses[0].lastState}'`. Expect: no `OOMKilled`.
- Fix: the limit was raised to 2 Gi for curation (`3efb6a83`). Raise it again in `doop.yaml` only if the host has the memory, then run Validation.

### Agent work was cut off by a restart

- Check: `kubectl -n doop logs deploy/doop-worker | grep '\[runner\]'`, then the same on `deploy/doop`. Expect: after a restart of the worker, `resume run=…` on the web server, then `claim` and `settle` for the same runs on the worker.
- Fix: none needed below two cut-offs in a row: the runner queues a cut-off run again with a note of what it did. Past that it fails with a reason and the person retries it. A rollout waits up to `DOOP_RUNNER_GRACE_MS` (25 s) for running work, then hands it back: `worker.yaml` leaves 40 s to stop.
- The web server still works some runs itself: the ones that use a person's desktop app, and the cards that read a GitHub repository. Its restart cuts those off, and they resume the same way.

### Asks and cards stay "queued"

- Check: `kubectl -n doop logs deploy/doop-worker --tail=50`. Expect: `[worker] up`, then `[runner] claim` for each run.
- Nothing after `[worker] up`: the web server is in `inline` mode, or the runs belong to it. Compare with `/healthz`.
- `no answer (ECONNREFUSED)`: the web server is down, or `DOOP_WEB_URL` leads nowhere. `answered again` ends it.
- Fix when the worker cannot start: go back to one process (above), then read its log at leisure.

### Uploaded images vanish after a restart

- Check: `kubectl -n doop get pvc doop-data`. Expect: `Bound`.
- Fix: `/app/data` must be on the `doop-data` volume (`8b79e5d1`). Re-apply `doop.yaml`.
