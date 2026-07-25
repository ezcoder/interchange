# RipCat swell watch

This is the local Interchange workflow host for RipCat's observed Southern
California swell posts. It polls on startup and then aligns subsequent runs to
the top and half-hour. The workflow definition carries the equivalent
`*/30 * * * *` schedule trigger.

RipCat owns the provider parsing, threshold state machine, square card, Meta
publisher, and durable local event state. Interchange owns when that isolated
pipeline runs. No monitoring or publishing code runs in the iOS app.

Set an absolute RipCat checkout path, test one dry cycle, then explicitly enable
the owner-approved recurring template:

```bash
export RIPCAT_REPO=/absolute/path/to/ripcat
bun run --cwd examples/ripcat-swell-watch once

export RIPCAT_SWELL_WATCH_LIVE=true
bun run --cwd examples/ripcat-swell-watch start
```

On the always-on Mac, install the same process as a launch agent:

```bash
./examples/ripcat-swell-watch/install-launch-agent.sh \
  /absolute/path/to/ripcat
```

The launch agent sources Instagram credentials from
`~/.hermes/profiles/ripcat/.env`, writes logs under `~/.ripcat-ops/`, and keeps
the Interchange process alive. Override the credential file with
`RIPCAT_SWELL_WATCH_ENV_FILE` when running `run-live.sh` directly.

The RipCat-side `ig_publishing_live` and `ig_swell_template_approved` flags
remain hard kill switches even when the Interchange process is in live mode.
Instagram credentials and the website asset checkout remain outside this
repository.

This example uses Interchange's local action host because the deployed sidecar
does not yet expose operator action handlers. Moving the unchanged workflow
definition into that host is a later architecture step.
