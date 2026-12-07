// The public configs a Djinni's Bunker and Perimeter are built from, as
// Tinfoil publishes them, parsed from YAML to JSON and otherwise untouched:
//
//   github.com/tinfoilsh/confidential-agent-sandbox  tinfoil-config.yml @ v0.1.51
//   github.com/tinfoilsh/confidential-agent-monitor  tinfoil-config.yml @ v0.1.73
//
// They are part of this keykeeper's measured code, so the release a user's
// keys are given to is one this code can name in full (release.ts), not one
// it was told about. Moving to a new tag means adding its config here.

export const BUNKER_TEMPLATES: Record<string, unknown> = {
  "v0.1.51": {
    "attested-keys": [
      {
        "id": "host-ssh",
        "key": "ecdsa-p256"
      },
      {
        "id": "owner-session",
        "key": "x25519"
      }
    ],
    "containers": [
      {
        "attestation": true,
        "cvm_admin": true,
        "env": [
          {
            "SANDBOX_OWNER_PUBLIC_KEY": ""
          },
          {
            "SANDBOX_INSTANCE_ID": ""
          },
          {
            "NO_MONITOR": ""
          }
        ],
        "healthcheck": {
          "interval": "5s",
          "retries": 12,
          "start_period": "120s",
          "test": [
            "CMD",
            "/healthcheck.sh"
          ],
          "timeout": "5s"
        },
        "image": "ghcr.io/tinfoilsh/confidential-agent-sandbox@sha256:ec3e902576f7b06bed96659d6b73cb4705a2d9be4260f26818aaf651d53983f6",
        "keys": [
          "host-ssh",
          "owner-session"
        ],
        "models": [
          "nix"
        ],
        "name": "workspace",
        "networks": [
          "dev"
        ],
        "persistent_volumes": [
          "workspace:/mnt/disk",
          "workspace:/nix"
        ],
        "ports": [
          "22:22"
        ],
        "restart": "on-failure",
        "stop_signal": "SIGRTMIN+3",
        "stop_timeout": 120,
        "tmpfs": {
          "/run": "rw,nosuid,nodev,mode=755"
        }
      }
    ],
    "cpus": 4,
    "cvm-version": "0.15.5-rc.3@sha256:2aec25a363b4eedc87d0d813d4cdf63885d2efbe13cbef87499afe2ab4d09454",
    "memory": 8192,
    "models": [
      {
        "exec": true,
        "mwp": "ddedddc1aaab545b04586ba48108e6d262e22d6d2006c931a87e9769ca539a7b_96441036800_2ad78ae0-6a47-52ba-a657-4bad159b1ff2",
        "name": "nix",
        "repo": "nix/sandbox-toolchain@vc0bn5x39xjalz9q0dyrk1s8w1wzqvgv"
      }
    ],
    "networks": {
      "dev": {
        "egress": "open"
      }
    },
    "shim": {
      "authenticated": false,
      "paths": [
        "/healthz",
        "/owner/ws"
      ],
      "tls-mode": "self-signed",
      "upstream-port": 8080
    },
    "volumes": [
      {
        "exec": true,
        "name": "workspace",
        "overlays": [
          {
            "model": "nix",
            "source": "nix/store",
            "target": "store"
          }
        ],
        "size": "30GiB"
      }
    ]
  },
};

export const PERIMETER_TEMPLATES: Record<string, unknown> = {
  "v0.1.73": {
    "attested-keys": [
      {
        "gid": 0,
        "id": "host-ssh",
        "key": "ed25519",
        "uid": 0
      },
      {
        "gid": 0,
        "id": "owner-session",
        "key": "x25519",
        "uid": 0
      }
    ],
    "containers": [
      {
        "command": [
          "-production",
          "-connector-workers",
          "-ssh-host-key",
          "/run/tinfoil/keys/host-ssh/private_key.pem",
          "-owner-session-key",
          "/run/tinfoil/keys/owner-session/private_key.pem",
          "-api",
          "0.0.0.0:8080",
          "-listen",
          "0.0.0.0:2223"
        ],
        "cvm_admin": true,
        "env": [
          {
            "MONITOR_OWNER_PUBLIC_KEY": ""
          },
          "TINFOIL_STORAGE_BUCKET",
          "AWS_CONTAINER_CREDENTIALS_FULL_URI"
        ],
        "image": "ghcr.io/tinfoilsh/confidential-agent-monitor@sha256:246c0328915e0814900d51a70b49b6dce4da41cf9286e492b13f59a3e42c796c",
        "keys": [
          "host-ssh",
          "owner-session"
        ],
        "name": "monitor",
        "networks": [
          "upstream"
        ],
        "ports": [
          "22:2223"
        ],
        "read_only": true,
        "restart": "always",
        "secrets": [
          "AWS_CONTAINER_AUTHORIZATION_TOKEN"
        ],
        "tmpfs": {
          "/tmp": "rw,noexec,nosuid,nodev,size=64m"
        },
        "user": "0:0"
      }
    ],
    "cpus": 2,
    "cvm-network": {
      "inbound-ports": [
        443,
        22
      ]
    },
    "cvm-version": "0.15.5-rc.3@sha256:2aec25a363b4eedc87d0d813d4cdf63885d2efbe13cbef87499afe2ab4d09454",
    "memory": 2048,
    "networks": {
      "upstream": {
        "egress": "open"
      }
    },
    "shim": {
      "authenticated": false,
      "origins": [
        "https://console.tinfoil.sh",
        "https://terminal.tinfoil.sh"
      ],
      "paths": [
        "/healthz",
        "/owner/ws"
      ],
      "upstream-port": 8080
    }
  },
};
