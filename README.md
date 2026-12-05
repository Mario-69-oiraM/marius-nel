# marius-nel.com

Personal site for Marius Nel — a static, dependency-free rebuild of the previous
Notion-hosted page, served from GitHub Pages.

## Structure

```
index.html            single-page site (hero, outcomes, how I work, books, timeline, contact)
books/index.html      Books index — nine companion-material entries, each still opening on notion.site (NEXAA-114 phase 1)
404.html              not-found page; forwards the old Notion Books URL to /books/ and other sub-page URLs to nel-id-au.notion.site
robots.txt            crawler directives
sitemap.xml           sitemap: / and /books/
.nojekyll             serve files verbatim; skip Jekyll processing
assets/css/site.css   all styles — design tokens, light/dark themes, print styles
assets/js/site.js     theme toggle, mobile nav, scroll spy (no dependencies)
assets/img/           headshot and favicon
deploy/CNAME          custom domain, prepared but not active (see the runbook)
docs/deploy-runbook.md  how this is hosted, published and cut over
cloudflare/software/   Worker for private downloads at /software, behind Cloudflare Access (see the runbook)
scripts/verify-site.sh  publish gate — asserts the HTML renders without JS
scripts/check-domain.sh  cutover check — DNS, TLS, HTTPS enforcement
scripts/install-hooks.sh  points git at .githooks (run once per clone)
.githooks/pre-push    runs the gate before any push that changes the site
```

No build step, no package manager, no framework. Edit the HTML and push.

## Running locally

```sh
python3 -m http.server 8000
# then open http://localhost:8000
```

Opening `index.html` directly with `file://` also works.

## Before pushing

Run this once per clone, and the gate then runs itself on every push:

```sh
./scripts/install-hooks.sh
```

To run it by hand:

```sh
./scripts/verify-site.sh
```

Checks the served HTML of `/` and `/books/` for a real `<title>`, `<meta
description>`, canonical and `og:` tags, an absolute `og:image`, reachable
assets, and content present **without JavaScript** — at least 300 words on the
front page, and on `/books/` the name of every one of the nine entries. That last check is the point of the whole
rebuild — the Notion page it replaces served 15 words and the title "Notion".

Pass a URL to check a deployment instead of the working tree:

```sh
./scripts/verify-site.sh https://mario-69-oiram.github.io/marius-nel/
```

## Checking the domain

`verify-site.sh` follows redirects and never looks at DNS, so it cannot tell a
working cutover from a domain still pointing elsewhere. That half is:

```sh
./scripts/check-domain.sh
```

Safe to run any time, no credentials needed. Today it reports `NOT CUT OVER`,
which is correct — `www.marius-nel.com` is still served by Notion and the switch
is the user's call. See the runbook.

## Deployment

**Live on the staging URL:** <https://mario-69-oiram.github.io/marius-nel/>

The method is **Pages "Deploy from a branch"** (`main` / `/ (root)`), not
Pages-via-Actions — our PAT gets 403 on the Pages and Actions REST APIs, so a
workflow-based deploy could not be created or debugged from here. Publishing is
just `git push` to `main`; `.nojekyll` makes Pages serve the files verbatim.

There is also no GitHub Actions CI here, and cannot be with the current
credential — the PAT has no `workflow` scope, so the remote rejects the push of
a workflow file outright. The gate runs as a pre-push hook instead.

One thing is left, and it is the user's decision, not an engineering step:

- The domain cutover takes `www.marius-nel.com` off Notion, so it happens only
  on the user's explicit approval. `deploy/CNAME` is prepared for it and is
  parked outside the repository root on purpose — a custom domain makes Pages
  redirect the `*.github.io` staging URL, which would break the preview before
  anyone has reviewed it.

Full steps, the recorded pre-cutover DNS, and the rollback are in
[`docs/deploy-runbook.md`](docs/deploy-runbook.md).

## Content sources

Copy, career timeline, skills narratives and the technology list were carried
over from the Notion site. The headshot is the original image from that page.
