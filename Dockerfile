# The keykeeper, for a Tinfoil Container (see tinfoil-config.yml).
#
# Node runs the TypeScript sources directly, so the image is the sources plus
# the two tools the Bunker controller shells out to: the Tinfoil CLI and ssh.
FROM node:24-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

ARG TINFOIL_CLI_VERSION=0.19.29
ARG TINFOIL_CLI_SHA256=5656e01ed4923238e0391bf948960e12a136adfa2eb3c01519278c2d67a0b7d5
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl openssh-client python3 \
 && curl -fsSL -o /tmp/tinfoil.tgz "https://github.com/tinfoilsh/tinfoil-cli/releases/download/v${TINFOIL_CLI_VERSION}/tinfoil-cli_${TINFOIL_CLI_VERSION}_linux_amd64.tar.gz" \
 && echo "${TINFOIL_CLI_SHA256}  /tmp/tinfoil.tgz" | sha256sum -c - \
 && tar -xzf /tmp/tinfoil.tgz -C /usr/local/bin tinfoil \
 && rm /tmp/tinfoil.tgz \
 && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY shared ./shared
COPY keykeeper/src ./keykeeper/src
COPY agent ./agent

# The root filesystem is read-only in the enclave. What must survive a
# restart goes to /data, a persistent volume the container config mounts and
# the keykeeper unlocks at boot (keykeeper/src/volume.ts); everything else the
# process writes goes under /state, which is memory.
RUN mkdir /data
ENV NODE_ENV=production \
    HOME=/state/home \
    DJINN_DATA_DIR=/data \
    DJINN_LISTEN=0.0.0.0 \
    TINFOIL_NO_UPDATE_CHECK=1 \
    PORT=8787
EXPOSE 8787
CMD ["node", "--disable-warning=ExperimentalWarning", "keykeeper/src/main.ts"]
