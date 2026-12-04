# Organization design

Organization design uses the same service, JWT verifier and CORS origin list as topic views. The adapter handles its routes before the global upload and CORS handlers. It registers these routes only when topic views are enabled. The feature requires no additional environment variables or dependencies.

## HTTP contract

- `GET /api/organization-designs` requires authentication and returns an object with an `organizations` array of strings and a `globalAdmin` boolean. The sorted, deduplicated list contains only organizations from explicit roles ending in `unit-users-creator` or `client-users-creator`. For the configured global administrator, the response also sets `globalAdmin` to true. It does not construct a list of all organizations.
- `GET /api/organization-designs/encodedOrg` returns `revision` as a string or null and `design` as an object or null. Encode the organization name exactly as `encodeURIComponent` does. Names are strings of at most 1024 characters, with no control characters or leading or trailing whitespace. They are never used as file paths.
- `PUT` on the same organization route accepts only `expectedRevision` and `design`. Use null for a record that has never been saved, otherwise use the UUID last read. The response contains the new `revision` and the validated `design`.
- `DELETE` on the same route accepts only `expectedRevision`. It returns a new `revision` and a null `design`. Resetting a design that has never been saved also creates a revision.
- `GET /api/topic-views/published/id/design` applies the same read permissions as the individual published view. Public views allow anonymous readers. A request supplying invalid credentials cannot fall back to anonymous access.
- `GET /api/topic-views/id/design` applies the existing read permissions for the protected view. Both topic view design routes return only `revision` and `design`. The service resolves the organization internally from the immutable owner ACL and omits the organization, user and permissions from the response.

The resolved design is the owner organization's current design, independent of the topic view's publication revision. The existing reader response still contains `id`, `revision` and `content`.

The service atomically rejects conflicting writes with HTTP 409 and the error code `CONFLICT`. A stale revision or null cannot overwrite a tombstone. The frontend must read again after a conflict and use the new tombstone revision when saving after a reset.

Reading and writing through the organization routes require valid authentication. Direct read access requires an exact organization membership, one of the organization's `unit-resources-creator`, `client-resources-creator`, `unit-users-creator` or `client-users-creator` roles, or the configured global administrator role. Writing and resetting require the exact role `org.unit-users-creator`, `org.client-users-creator` or the global administrator role. Resource administration or membership alone cannot change a design. Permissions do not descend from parent organizations. Existing JWT group normalization still applies.

Missing or invalid credentials yield HTTP 401, insufficient organization permissions yield HTTP 403, and missing or inaccessible topic views yield HTTP 404. Authentication dependency or store failures yield HTTP 503 without internal error details. The response uses the existing `error` object with a `code` field.

## Design and logo

A design has exactly five fields: `name`, `subtitle`, `font`, `tokens` and `logo`. After trimming leading and trailing whitespace, `name` must contain 1 to 100 characters and `subtitle` may contain 0 to 160. Angle brackets and control characters below 32 are rejected. The allowed fonts are `system`, `humanist` and `serif`.

The `tokens` object requires exactly these eleven six-digit hexadecimal colors:

- primary
- primaryText
- surface
- background
- text
- mutedText
- border
- strongBorder
- accent
- softSurface
- insightSurface

The service checks contrast for text, charts, semantic hints and tinted surfaces. Text requires a contrast ratio of at least 4.5, and the primary color on chart surfaces requires at least 3. Invalid values cause the service to reject the whole design so that it cannot silently save a substitute. An empty subtitle is valid.

The `logo` field is empty or contains a canonical `data:image/png;base64` URL. Paths, external URLs, SVG and other formats are rejected. The decoded PNG must fit within 256 KiB and measure at most 1024 pixels on each side. Only non-interlaced 8-bit RGB or RGBA is supported. The decoder accepts IHDR, consecutive IDAT chunks and a final IEND. It rejects extra chunks, trailing data, invalid CRCs, invalid headers and noncanonical Base64.

The zlib decompression limit is the scanline data size calculated from width, height and channel count, up to 4195328 bytes. All compressed bytes must form exactly one zlib stream. Each row must contain the exact number of pixels and a PNG filter value from 0 to 4. This rejects incomplete rasters, invalid filters and decompression bombs. The frontend can use Canvas to normalize logos to this PNG format.

JSON requests use the same 1 MiB limit, UTF-8 validation and Content-Type checks as topic views. OPTIONS allows only the configured exact origins, the methods for the route, and the Authorization and Content-Type headers. All responses use `no-store` and `nosniff`.

## Persistence and backup

The dedicated store, `organization-designs.db`, resides in the existing validated data directory. Service initialization checks the storage path before opening it. Organization names map to internal keys using SHA-256. The design and its PNG share a record. The store serializes compare-and-swap operations and acknowledges a change only after NeDB compaction succeeds. A reset stores a tombstone with a new revision.

One service process owns the entire data directory exclusively. As with the existing store, there is no cross-process file lock. A second writer is unsupported. At startup the service revalidates every stored design, including its PNG, before opening a listener. Shutdown waits for the shared operation queue to drain and closes both stores.

Offline backup and restore include `organization-designs.db` with its size and SHA-256 in the manifest. They validate every record, including logos and tombstones, and leave the backup source intact. Earlier backups without this file can still be restored and start with an empty organization design store. The manifest version remains 2. Backups containing organization designs require the updated restore adapter because older adapters reject the extra manifest entry. Full directory backups must also include the new file.
