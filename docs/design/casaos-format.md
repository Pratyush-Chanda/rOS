# CasaOS Compose format survey (real data)

Source: https://github.com/IceWhaleTech/CasaOS-AppStore (clone depth 1, `Apps/<AppName>/docker-compose.yml`).
Store content was NOT committed to this repo; this file records only observed-format statistics.

## Scope
- Apps with a `docker-compose.yml`: **183**
- Parse failures (vendored safe-schema parser): **0**
- Total service images: **259**  |  Single-service apps: **157**  |  Multi-service apps (>1 service): **26**

## Top-level keys (document level)
| key | apps | % |
|---|---|---|
| `name` | 183 | 100.0 |
| `services` | 183 | 100.0 |
| `x-casaos` | 183 | 100.0 |
| `networks` | 26 | 14.2 |
| `version` | 5 | 2.7 |
| `configs` | 2 | 1.1 |
| `volumes` | 1 | 0.5 |

## Service-level keys
| key | apps using | % |
|---|---|---|
| `image` | 259 | 141.5 |
| `restart` | 247 | 135.0 |
| `container_name` | 242 | 132.2 |
| `volumes` | 231 | 126.2 |
| `environment` | 196 | 107.1 |
| `x-casaos` | 189 | 103.3 |
| `ports` | 184 | 100.5 |
| `deploy` | 178 | 97.3 |
| `network_mode` | 118 | 64.5 |
| `networks` | 101 | 55.2 |
| `privileged` | 42 | 23.0 |
| `healthcheck` | 42 | 23.0 |
| `depends_on` | 41 | 22.4 |
| `command` | 38 | 20.8 |
| `cpu_shares` | 15 | 8.2 |
| `devices` | 13 | 7.1 |
| `labels` | 12 | 6.6 |
| `cap_add` | 9 | 4.9 |
| `extra_hosts` | 8 | 4.4 |
| `hostname` | 8 | 4.4 |
| `user` | 7 | 3.8 |
| `entrypoint` | 6 | 3.3 |
| `stop_grace_period` | 5 | 2.7 |
| `security_opt` | 4 | 2.2 |
| `logging` | 3 | 1.6 |
| `stdin_open` | 3 | 1.6 |
| `tty` | 3 | 1.6 |
| `shm_size` | 3 | 1.6 |
| `runtime` | 3 | 1.6 |
| `expose` | 2 | 1.1 |
| `pid` | 2 | 1.1 |
| `init` | 2 | 1.1 |
| `ipc` | 2 | 1.1 |
| `configs` | 2 | 1.1 |
| `working_dir` | 2 | 1.1 |
| `sysctls` | 2 | 1.1 |
| `profiles` | 2 | 1.1 |
| `tmpfs` | 1 | 0.5 |
| `cap_drop` | 1 | 0.5 |
| `ulimits` | 1 | 0.5 |
| `group_add` | 1 | 0.5 |

## Top-level `x-casaos` keys
| key | apps | % |
|---|---|---|
| `id` | 183 | 100.0 |
| `architectures` | 183 | 100.0 |
| `category` | 183 | 100.0 |
| `icon` | 183 | 100.0 |
| `title` | 183 | 100.0 |
| `version` | 183 | 100.0 |
| `website` | 183 | 100.0 |
| `update_at` | 182 | 99.5 |
| `release_notes` | 182 | 99.5 |
| `repo` | 182 | 99.5 |
| `support` | 182 | 99.5 |
| `docs` | 182 | 99.5 |
| `description` | 180 | 98.4 |
| `tagline` | 180 | 98.4 |
| `author` | 178 | 97.3 |
| `port_map` | 177 | 96.7 |
| `screenshot_link` | 175 | 95.6 |
| `main` | 174 | 95.1 |
| `developer` | 172 | 94.0 |
| `index` | 139 | 76.0 |
| `thumbnail` | 129 | 70.5 |
| `tips` | 107 | 58.5 |
| `scheme` | 99 | 54.1 |
| `store_app_id` | 32 | 17.5 |
| `hostname` | 8 | 4.4 |
| `envs` | 1 | 0.5 |
| `ports` | 1 | 0.5 |
| `volumes` | 1 | 0.5 |
| `screenshot` | 1 | 0.5 |
| `en_US` | 1 | 0.5 |
| `zh_CN` | 1 | 0.5 |
| `ar_SA` | 1 | 0.5 |
| `de_DE` | 1 | 0.5 |
| `es_ES` | 1 | 0.5 |
| `fr_FR` | 1 | 0.5 |
| `hu_HU` | 1 | 0.5 |
| `it_IT` | 1 | 0.5 |
| `ru_RU` | 1 | 0.5 |
| `pl_PL` | 1 | 0.5 |
| `pt_BR` | 1 | 0.5 |
| `sv_SE` | 1 | 0.5 |
| `uk_UA` | 1 | 0.5 |

## Service-level `x-casaos` keys
| key | apps | % |
|---|---|---|
| `volumes` | 165 | 90.2 |
| `ports` | 148 | 80.9 |
| `envs` | 131 | 71.6 |
| `command` | 1 | 0.5 |

## Images
- Tagged images (e.g. `vaultwarden/server:1.36.0`): **251**
- Digest-pinned images (`@sha256:...`): **8**
- Sample tagged images: 2fauth/2fauth:6.1.3, actualbudget/actual-server:26.5.2, adguard/adguardhome:v0.107.79, adminer:5.4.2, ghcr.io/getalby/hub:v1.22.2, xhofe/alist:v3.40.0, xjxjin/alist-sync:1.1.5

## network_mode
- `bridge`: 99 apps
- `host`: 18 apps
- `default`: 1 apps

## Refused-by-default / security-sensitive features
- privileged: **8**
- devices: **13**
- cap_add: **9**
- bind-mount of docker.sock: **8**

## Volume / bind-mount sources
- /DATA/AppData/$AppID[/sub]: **218**
- /DATA/<other folder>[/sub]: **116**
- named volume (no leading slash): **0**
- absolute host path (any): **34**
- other/unnamed: **0**

Example absolute host paths seen (outside /DATA, would be `bind_mount_outside_root`):
  - `/`
  - `/DATA`
  - `/ROMS/nes`
  - `/dev/net/tun`
  - `/etc/group`
  - `/etc/localtime`
  - `/etc/localtime:/etc/localtime:ro`
  - `/etc/os-release`
  - `/etc/passwd`
  - `/etc/resolv.conf`
  - `/etc/timezone`
  - `/lib/modules`
  - `/lib/modules:/lib/modules`
  - `/media/ZimaOS-HD/Media`
  - `/mnt`
  - `/opt/vc/lib`
  - `/proc`
  - `/run/dbus`
  - `/run/udev`
  - `/sys`
  - `/var/games/mineos/minecraft:/var/games/minecraft`
  - `/var/lib/docker/volumes/b098c98b2c5dec792246dc33375853c05958ace7c144f4aa157326a6f6c0de4c/_data`
  - `/var/lib/libvirt`
  - `/var/lib/zerotier-one`
  - `/var/run/libvirt/libvirt-sock`

## Variables observed (`$NAME` / `${NAME}`)
| variable | apps |
|---|---|
| `$AppID` | 220 |
| `$TZ` | 70 |
| `$PGID` | 43 |
| `$PUID` | 43 |
| `$OPENAI_ACCESS_TOKEN` | 4 |
| `$MYJDOWNLOADER_EMAIL` | 1 |
| `$MYJDOWNLOADER_PASSWORD` | 1 |
| `$MYJDOWNLOADER_DEVICE_NAME` | 1 |
| `$JDOWNLOADER_HEADLESS` | 1 |
| `$HOSTNAME` | 1 |

## Port mappings
- short form (string, e.g. "8080:80"): **22**  (3-part "iface:published:target": 0)
- long form (object {target,published,protocol}): **245**  (published with interface: 0)
- protocol tcp: **226**
- protocol udp: **17**
- protocol other: **1**

## restart values
- `unless-stopped`: 230
- `always`: 14
- `no`: 2
- `on-failure`: 1

## deploy keys
- `resources`: 178

## Notes for rOS compatibility
- Real CasaOS apps overwhelmingly use **image tags** (251 tagged vs 8 digest-pinned across 259 images), so R3.7 tag-to-digest resolution is essential for any import acceptance.
- Common harmless keys to ignore-and-list: restart, container_name, labels, healthcheck, depends_on, service-level x-casaos.
- Common security-sensitive refusals: privileged (8), network_mode host (18), devices (13), cap_add (9), docker.sock binds (8), udp ports (17), volumes outside configured roots.
- /DATA/AppData/$AppID (218) is the dominant volume pattern and maps cleanly to the @app-data symbolic root. /DATA/<other> (116) maps to @home per R3.4.
