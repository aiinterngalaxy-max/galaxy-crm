# Render + Canva backends: Galaxy CRM owns the trigger

Raised 2026-09-06 from the CEO repo's hourly health audit. This is a request TO this repo, not a
change made in it — the decision about when a render is needed belongs here, where user sessions
are known, not in a scheduled task that cannot see them.

## The problem

Two Windows scheduled tasks start regardless of whether anyone is using Galaxy CRM:

| task | trigger | last known state |
|---|---|---|
| `GalaxyRenderServer` | **At logon** | terminated mid-run |
| `GalaxyCanvaBackend` | **At boot** | failed, exit 1, last ran 2026-08-29 |

So they start on every boot and logon, hold RAM, and — as the table shows — have been failing
unnoticed for over a week, because nothing was checking and nothing was using them anyway. Krish's
words on 2026-09-06: *"when someone is in Galaxy CRM on the desktop… right now there will be zero
users, then there is no point of running another render."*

That is correct, and it is not fixable in the scheduler. A boot trigger cannot know about users.
Only this repo can.

## What Galaxy CRM should do

**Start them on demand, stop them when idle.** Concretely:

- When a CRM session becomes active and a render/Canva capability is actually needed, start the
  backend if it is not already up.
- When the last active session ends (or after an idle timeout), stop it.
- Never assume it is running. Start-if-needed must be idempotent — calling it when it is already
  up must be harmless.

The commands, from any normal (non-elevated) shell:

```powershell
schtasks /run /tn "GalaxyRenderServer"      # start
schtasks /end /tn "GalaxyRenderServer"      # stop
schtasks /query /tn "GalaxyRenderServer" /fo LIST   # state
```

**Verify the permission before relying on it.** `/run` and `/end` were confirmed to work
non-elevated on this machine against the `Galaxy Watchdog` task on 2026-09-06, while `/change`
(editing a task) was denied. These two tasks were not individually tested, and task ACLs can
differ — check them once during implementation rather than discovering it in production.

## What has NOT been done, and why

**The auto-start triggers are still enabled.** Disabling them before this repo can start the
backends on demand would mean rendering silently breaks for the first person who opens CRM. The
tooling is ready and waiting on the CEO repo side:

```powershell
# run as administrator, ONLY once CRM starts the backends on demand
powershell -File galaxy_tasks.ps1 pause crm-render
powershell -File galaxy_tasks.ps1 resume crm-render     # to undo
```

That records the pause in `paused_tasks.json` with the reason, so the hourly health audit reports
the tasks as PAUSED rather than as failures. A disabled task with no recorded reason still fails
loudly — that protection exists because the whole pipelines stack died silently for 31 hours on
2026-07-27 after a maintenance window left a task disabled.

## Also worth fixing while you are in here

Both tasks were failing before any of this. `GalaxyCanvaBackend` exits 1; `GalaxyRenderServer` is
terminated mid-run. Making them on-demand stops them wasting RAM, but it does not make them work —
whoever implements the trigger should confirm the backend actually starts and serves before
wiring CRM to depend on it.
