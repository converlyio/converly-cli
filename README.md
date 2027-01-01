# Converly CLI

Set up and manage [Converly](https://converly.io) conversion tracking from the command line. Built for AI agents (Claude Code, OpenClaw, Codex) and for people.

Converly tracks form submissions on your website and sends them as conversions to ad platforms (Google Ads, Meta, GA4, LinkedIn, TikTok and more), including server-side delivery like Google Enhanced Conversions and Meta CAPI.

## Install

You need Node.js 18 or newer. If you don't have it, install the current version from [nodejs.org](https://nodejs.org).

```bash
npm install -g @converly/cli
```

This installs the `converly` command. To try it without installing anything, put `npx @converly/cli` in place of `converly`, for example `npx @converly/cli login`.

## Log in

```bash
converly login
```

This opens your browser. Log in, or create an account there (new accounts start a 14-day free trial with no credit card). The CLI stores its login in `~/.converly/config.json`, so there's no API key to copy around. The login can't touch billing, delete sites, or read your ad platform credentials.

On a server, over SSH, in CI, or anywhere without a browser, use device login:

```bash
converly login --device
```

It prints a short code and a link. Open the link on any phone or computer, check the code matches, and approve. The CLI switches to device login by itself when it can't open a browser.

Automated jobs can set `CONVERLY_API_KEY` instead.

## See what's left to do

```bash
converly status
```

A checklist of your setup: what's done, what isn't, and the exact command for each next step. Run it any time.

## Set up tracking

```bash
converly status
converly sites update site_XXX --domain example.com
converly destinations connect google-ads --site site_XXX
converly handoffs wait hdf_XXX               # finish connecting in the browser
converly destinations conversions google-ads --site site_XXX   # pick the conversion to report
converly flows create --site site_XXX --name "Demo requests" \
  --trigger generic-form --destination google-ads --conversion-id 123456
converly flows validate flow_XXX
converly flows publish flow_XXX
converly install snippet site_XXX            # then add the tag to your website's <head>
```

The tag only reports in once a flow is published, so publish first, then add it. Then submit the real form on your website once and check it arrived:

```bash
converly events list --limit 10
converly events get evt_XXX                  # whether each ad platform accepted it, and why not
```

A No consent conversion proves the script and flow work, but not delivery to an ad platform. No consent is not a failure. Read the consent note and each destination's result. When contact details were not collected, find the test by time and flow without an email filter.

## Cookie consent

```bash
converly consent get site_XXX
converly consent enable site_XXX --integration <banner_id>
converly consent settings site_XXX --banner-missing hold --gpc-mode on
converly consent disable site_XXX
converly events list --status no_consent
```

Use a banner ID returned by `consent get`. Enable and disable ask for confirmation. Ask the user and get their yes before enabling or disabling. Pass `--yes` only after the user agrees. A banner Converly has not seen needs a separate confirmation, or `--banner-confirmed`. Follow the returned setup instructions and check whether the saved settings are live.

## Help and support

```bash
converly docs search "cookie banner"         # search Converly's help articles
converly docs read <article url>             # read one in full
converly support --kind question --message "..." --yes
```

`converly support` sends a request to Converly support with your account and site details attached. `--yes` confirms you want it sent.

## Output

In a terminal, `login`, `status`, `whoami`, `events get`, `docs`, `support` and error messages print plain sentences. Everywhere else, for example when an AI agent or a script runs the CLI, every data command prints one JSON document on stdout. Use `--output json` or `--output text` to choose (or set `CONVERLY_OUTPUT`).

## For AI agents

The agent runbook lives at [github.com/converlyio/converly-agent](https://github.com/converlyio/converly-agent). Install it with `npx skills add converlyio/converly-agent` or `clawhub install converly`. It teaches the full workflow, including the parts that need a person (approving a login, authorizing an ad platform, adding the tag to the website).

Design notes for agent use:

- When stdout isn't a terminal, stdout is one JSON document for every data command (help and version print text), and progress goes to stderr. Pass `--output json` to be certain.
- Exit code 0 means success. Errors are JSON on stderr with the API's error code.
- `converly login --device` is the way to log in from a headless agent: it prints a code and a link for the person to approve.
- Consent commands read the current settings before a change. If someone changes them before the save, the change is refused. If the result is uncertain, read the settings again before making another change. Other POST commands generate an idempotency key. Pass the same `--idempotency-key` value when repeating those commands to avoid duplicates.
- Ad platform credentials never pass through the CLI. Connecting a destination returns a Converly-hosted link where a person authorizes the platform directly.

## All commands

Run `converly help` for the full list, or `converly help <command>` for one command's usage. Anything the named commands don't cover is reachable via `converly api <METHOD> <path>`. The full REST API is documented at [developers.converly.io](https://developers.converly.io).

## License

MIT
