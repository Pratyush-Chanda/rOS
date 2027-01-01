# rOS Live Acceptance Test Results

Date: 2027-01-01T13:45:38.298Z
Engine: rootless Podman podman version 6.1.4

## Summary

| App | Badge | Preview | Commit | Approve | Start | HTTP | Stop | Remove | Notes |
|-----|-------|---------|--------|---------|-------|------|------|--------|-------|
| Vaultwarden | works with changes | ✓ | ✓ | ✓ | ✓ | ✓ (200) | ✓ | ✓ |  |
| Memos | works with changes | ✓ | ✓ | ✓ | ✓ | ✓ (200) | ✓ | ✓ |  |
| Uptime Kuma | works with changes | ✓ | ✓ | ✓ | ✓ | ✓ (200) | ✓ | ✓ |  |
| BentoPDF | works with changes | ✓ | ✓ | ✓ | ✗ | ✓ (200) | ✓ | ✓ |  |
| Navidrome | works with changes | ✓ | ✓ | ✓ | ✓ | ✓ (200) | ✓ | ✓ |  |
| Filebrowser | works with changes | ✓ | ✓ | ✓ | ✓ | ✓ (200) | ✓ | ✓ |  |
| FreshRSS | works with changes | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ |  |
| AdGuardHome | blocked | ✓ | ✗ (refused) | N/A | N/A | N/A | N/A | N/A | protocol_not_supported, protocol_not_supported |
| Portainer | blocked | ✓ | ✗ (refused) | N/A | N/A | N/A | N/A | N/A | bind_mount_outside_root |

## Details

### Vaultwarden
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- HTTP Check: OK (status 200, port 10380)
- Stop: OK
- Remove: OK

### Memos
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- HTTP Check: OK (status 200, port 5230)
- Stop: OK
- Remove: OK

### Uptime Kuma
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- HTTP Check: OK (status 200, port 3001)
- Stop: OK
- Remove: OK

### BentoPDF
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: FAILED
- HTTP Check: OK (status 200, port 3000)
- Stop: OK
- Remove: OK

### Navidrome
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- HTTP Check: OK (status 200, port 4533)
- Stop: OK
- Remove: OK

### Filebrowser
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- HTTP Check: OK (status 200, port 8000)
- Stop: OK
- Remove: OK

### FreshRSS
- Badge: works with changes
- Preview: OK
- Commit: OK
- Approve: OK
- Start: OK
- Stop: OK
- Remove: OK

### AdGuardHome (BLOCKED)
- Badge: blocked
- Refusals: protocol_not_supported, protocol_not_supported
- Commit refused: YES

### Portainer (BLOCKED)
- Badge: blocked
- Refusals: bind_mount_outside_root
- Commit refused: YES
