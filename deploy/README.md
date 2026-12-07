# Deploying Djinn

Two things are deployed, to two places, on purpose.

| What | Where | Sees |
|---|---|---|
| The PWA (static files) | GitHub Pages, at `djinn.ahrussell.com` | Nothing. It serves files. |
| The keykeeper | A Tinfoil Container | Keys, but only inside an enclave whose code clients can verify |

The PWA's origin is the passkey relying party, so it must be a stable HTTPS
hostname. The keykeeper's hostname is baked into each PWA build and into its
Content-Security-Policy: the page can talk to that host and no other.

## The keykeeper (Tinfoil Container)

`Dockerfile` is the image: the sources, the Tinfoil CLI and ssh.
`tinfoil-config.yml` at the repository root is the measured config.

One-time setup, by the account owner:

1. The Tinfoil account needs an **organization**. Custom containers cannot be
   created in a personal context (`Error: organization context required`).
2. Create an admin API key in the organization and store it as a secret,
   reading the value from the clipboard so it never lands in shell history:

   ```bash
   pbpaste | tinfoil secret create TINFOIL_ADMIN_KEY --value-file -
   ```

3. The image at `ghcr.io/ahrussell/djinn` must be pullable: either make the
   package public, or give Tinfoil a classic token with `read:packages`
   (`tinfoil registry set ghcr`).

Each release:

1. Run the **Build Image** workflow. Copy the digest from its summary into
   `image:` in `tinfoil-config.yml` and commit.
2. Run the **Tinfoil Release** workflow with a version (`v0.1.0`). It tags
   the commit, measures the config and publishes a signed release.
3. Create or update the container:

   ```bash
   tinfoil container create djinn-keykeeper --repo ahrussell/djinn --tag v0.1.0 --public --secret TINFOIL_ADMIN_KEY
   ```

4. Note the container's domain (`tinfoil container get djinn-keykeeper`) and
   rebuild the PWA against it (below).

Enrolments, delegations, sealed vaults and queued messages are kept on a
persistent volume, so they survive a restart or a new release. Set it up
once:

```sh
openssl rand -base64 32 | tinfoil secret create DJINN_VOLUME_KEY --value-file -
tinfoil volume create djinn-state --size 1GB --host <the container's host>
```

and create the container with `--secret DJINN_VOLUME_KEY --volume
djinn-state:state`. The keykeeper unlocks the volume itself at boot, and
initializes it the first time. Tinfoil manages that secret and so could read
the volume: nothing kept there is secret, and nothing secret should ever be
added to it. Lose the secret and the volume is unreadable, which costs the
enrolments and nothing else.

What a restart still forgets, on purpose, is every user's live keys: each
user re-arms with their passkey the next time they open the app.

Updating to a new release (`tinfoil container update djinn-keykeeper --tag
vX.Y.Z --yes`) stops the old enclave first, so there is a short outage.

## The PWA (GitHub Pages)

The **Publish the PWA** workflow (`.github/workflows/pages.yml`) builds the
site with `pwa/build.ts` and publishes it to GitHub Pages on every push to
`main` that touches the PWA. What is live is therefore always the build of a
public commit.

`deploy/pages/site.env` names the keykeeper the site talks to and the
release of it the page trusts. After releasing a new keykeeper and updating
the container, change `DJINN_KEYKEEPER_RELEASE` there and push: that is the
whole PWA deploy.

Set up once: Pages enabled for the repository with "GitHub Actions" as the
source and `djinn.ahrussell.com` as the custom domain, and a `djinn` A record
at Gandi pointing at GitHub Pages (`185.199.108.153`). If the certificate is
not issued after the DNS change, remove and re-add the custom domain.

Pages cannot set response headers, so the Content-Security-Policy lives in
the page's `<meta>` tag, and the build emits `.js` modules because Pages
would serve `.ts` as video.

`deploy/box/` is the earlier setup, a container behind the shared Caddy on
the Hetzner box. It still works against the same build output but is no
longer where the hostname points.
