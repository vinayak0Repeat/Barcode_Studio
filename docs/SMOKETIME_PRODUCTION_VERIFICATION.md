# SmokeTime Production Verification — Barcode Studio

**Audit type:** read-only code audit. No application code was changed, no Shopify API
call was made, no database was touched, no `.env` was opened.
**Audited tree:** `barcode-studio/` (React Router + TypeScript, Prisma/Postgres, Shopify
Admin GraphQL pinned to `ApiVersion.July26` = **2026-07**, `app/shopify.server.ts:16`).
**Date:** 2026-11-28. Shopify docs consulted live (2026-07 is the latest stable version;
2026-10 is release candidate; **2027-01 does not exist yet**).

Every claim below cites `file:function` with line numbers from the current working tree.
Anything not verifiable from the repo/docs is marked **UNVERIFIED** with the check that
would settle it.

---

## 0. Verdict

1. **Safe to install READ-ONLY: YES, with 3 conditions.** The app performs **zero**
   Shopify mutations when `ALLOW_SHOPIFY_WRITES=false` and `WRITE_ALLOWED_SHOPS` is
   empty — every write path funnels through one guard
   (`barcodeWriter.server.ts:assertWriteAllowed`, lines 31–46) that refuses first.
2. Conditions: (a) set `ALLOW_SHOPIFY_WRITES=false` **explicitly** — the code default
   when the variable is *unset* is **ALLOWED**, and `.env.example` ships `"true"`
   (`.env.example:20`); (b) fix the webhook `api_version = "2027-01"` in both tomls
   (nonexistent version — will break `shopify app deploy`/webhooks); (c) verify the
   OAuth redirect URL pairing (`/api/auth` in toml vs `/auth/*` route) on staging
   first — a bad redirect blocks install entirely.
3. **Safe to enable writes for 3–5 variants: YES, with conditions.** The write engine
   is genuinely careful (all-or-nothing batches, snapshot+compensation+burn, CAS on
   stock, per-shop job lock), and "Generate" never touches a variant that already has
   a barcode/SKU (`engine.server.ts:498-500`, `sku/engine.server.ts:401-404`).
4. Conditions before the first write: take a full snapshot of current SKU/barcode
   values (there is **no UI export of all values** — use the SQL in §9.1 or Shopify's
   own product CSV), notify every system that reads SKU/barcode (§5), and accept that
   **no previous-value record survives a successful write** (§7.2) — rollback after
   success depends entirely on that external snapshot.
5. **Paths that CAN overwrite existing data today:** `resolveDuplicates` (keep-oldest
   duplicate resolve — replaces real duplicate barcodes, `engine.server.ts:559-630`),
   manual `setBarcode`/`setSku` (edit modals — replace any value,
   `engine.server.ts:632-669`, `sku/engine.server.ts:454-490`), and the engine-level
   `force:true` option / `regenerateOne` (`engine.server.ts:671-680` — defined but
   **no UI caller**; dead code but live surface if any code ever calls it).
   Generate (default), Print-Labels generate, and stock edit **cannot** overwrite
   barcode/SKU (stock edit writes inventory quantities only).
6. **The default configuration creates NO new store data structures.** Only Shopify's
   native variant `barcode` and native `inventoryItem.sku` are ever written. The two
   `$app` metafield *definitions* are gated behind
   `ENABLE_VARIANT_METAFIELD_DEFINITIONS === "true"` (default OFF,
   `shopify.server.ts:30-32`) — and note: that mutation is **not** behind the write
   guard (§1.1). Leave it unset for SmokeTime.
7. **The permission screen will still request write scopes** (`read_products,
   write_products, read_inventory, write_inventory` — both tomls, line 10). The guard
   is app-side only; Shopify will happily let the token write if the app ever asks.
   Tell the store owner this before they approve.
8. **Uninstall/compliance handlers are stubs** — `app/uninstalled` deletes only
   `Session` rows (`webhooks.app.uninstalled.tsx:12-14`); `shop/redact`,
   `customers/redact`, `customers/data_request` log and return 200
   (`webhooks.shop.redact.tsx:4-10`). All catalog/activity/print data is retained in
   our Postgres after uninstall. GDPR consideration before a real client store.
9. **Read fidelity is good** (cursor pagination on products AND variants, failed
   syncs never marked complete, cache deletes hit only our DB), with one caveat:
   whether the unfiltered `products` query returns draft/archived products is
   **UNVERIFIED** (settle empirically, §9.3). The former "invalid = length ≠
   configured length" rule has been REMOVED for Code128 (2026-11-30): supplier
   barcodes of any length are now valid; only empty or non-printable-ASCII
   values are invalid (§4.4).
10. **Bottom line:** install read-only is safe once the three conditions in (2) are
    met; first writes are safe for 3–5 barcode-missing variants once the §7.4
    safeguards (snapshot + small batch + notification) are in place.

---

## 1. Shopify call inventory (Phase 1)

### 1.1 Mutations — 4 total, one NOT behind the write guard

| # | Mutation | file:function | Writes (exact fields) | Triggered by | Behind write guard? | Other flag |
|---|----------|---------------|------------------------|--------------|---------------------|------------|
| M1 | `productVariantsBulkUpdate` (`SetVariantBarcodes`) | `app/services/shopify/barcodeWriter.server.ts:59-105` (`writeProductBarcodes`) | `ProductVariantsBulkInput: { id, barcode }` per variant of ONE product; `allowPartialUpdates: false` | Generator page "Generate" (`app.generator.tsx:131-143`), Print Labels "Generate Barcode" (`app.print-labels.tsx:321-345`), Missing report generate (`app.generator.missing.tsx:48-66`), Duplicates resolve (`app.generator.duplicates.tsx:58-87`), manual `setBarcode` (`engine.server.ts:664-666`), `regenerateOne` (`engine.server.ts:671-680`, **no UI caller**), compensation restores (`engine.server.ts:246-268`) | **YES** — `assertWriteAllowed(shopDomain)` at `barcodeWriter.server.ts:65` (ALLOW_SHOPIFY_WRITES ≠ "false" AND shop ∈ WRITE_ALLOWED_SHOPS) | — |
| M2 | `productVariantsBulkUpdate` (`SetVariantSkus`) | `barcodeWriter.server.ts:118-172` (`writeProductSkus`) | `ProductVariantsBulkInput: { id, inventoryItem: { sku } }` only; never barcode/price/inventory | SKU Generator generate (`app.sku-generator.tsx:129-142`), Missing SKUs report, manual `setSku` (`sku/engine.server.ts:482-484`), SKU compensation (`sku/engine.server.ts:187-205`) | **YES** — `assertWriteAllowed` at `barcodeWriter.server.ts:124` | — |
| M3 | `inventorySetQuantities` (`SetVariantStock`) | `app/services/shopify/inventoryWriter.server.ts:188-272` (`writeInventoryLevel`) | ONE level's `available` quantity (compare-and-set via `changeFromQuantity`, `reason: "correction"`, `@idempotent(key:)`) | Print Labels stock cell "setStock" (`app.print-labels.tsx:394-428`); `undoVariantStock` (`inventory/engine.server.ts:424-434`, **no UI caller**) | **YES — triple guard**: `assertInventoryWriteAllowed` (`inventoryWriter.server.ts:54-61`) = ALLOW_INVENTORY_WRITES === "true" AND ALLOW_SHOPIFY_WRITES ≠ "false" AND shop allowlisted | `ALLOW_INVENTORY_WRITES` (default OFF) |
| M4 | `metafieldDefinitionCreate` | `app/services/metafield-definitions.server.ts:24-95` (`ensureVariantMetafieldDefinitions`) | Creates 2 app-owned metafield **definitions** (not values): `$app:pacific_smoke_sku`, `$app:valor_sku` on PRODUCTVARIANT, `single_line_text_field` | Install/re-auth `afterAuth` hook ONLY (`app/shopify.server.ts:30-32`) | **NO — not behind the write guard.** Gated solely by `ENABLE_VARIANT_METAFIELD_DEFINITIONS === "true"` (default OFF when unset). Also bypasses the throttled client (raw `admin.graphql`, line 28) | `ENABLE_VARIANT_METAFIELD_DEFINITIONS` |

**Flag: M4 is the only mutation not covered by `ALLOW_SHOPIFY_WRITES`.** It is safe
only because its own flag defaults to off and `.env.example` ships it empty
(`.env.example:10-12`) and `docs/DEPLOYMENT_GUIDE.md:164` says "leave unset for
client store". Keep it unset for SmokeTime. If it runs, it creates two definitions
visible under Settings → Custom data (nothing else; it writes no metafield values).

No other mutation exists in the app: `appSubscription`/billing — none (repo has no
billing code, `docs/PROJECT_OVERVIEW.md` §18.16); bulk operations —
`bulkFullSync()` deliberately throws (`catalog/sync.server.ts:525-527`); metaobject,
tag, collection, price, theme mutations — none (grep over `app/`, `extensions/`,
`scripts/`).

### 1.2 Queries — 5 documents, no customer/order/personal data anywhere

| # | Query | file:function | Reads (exact fields) | Notes |
|---|-------|---------------|----------------------|-------|
| Q1 | `CatalogPage` | `queries/catalog.ts:60-86`, executed in `catalog/sync.server.ts:266-275` | products (50/page, cursor): id, title, vendor, productType, status, featuredImage.url, createdAt, updatedAt; variants (10/product): id, title, displayName, sku, barcode, price, compareAtPrice, inventoryQuantity, inventoryItem.id, selectedOptions, position, createdAt, updatedAt | Full + delta sync; `query` filter null for full sync |
| Q2 | `ProductVariantsPage` | `queries/catalog.ts:89-104`, `catalog/sync.server.ts:57-77` (`fetchAllVariants`) | same variant fields, next page for one product | Follows variant pagination so >10-variant products are never truncated |
| Q3 | `ProductById` + `ProductVariantsAfter` | `queries/catalog.ts:107-122`, `catalog/webhookApply.server.ts:21-83` | same product + variant fields | Webhook refetch (products/create, products/update) |
| Q4 | `InventoryLevelsForItems` | `catalog/inventoryLevels.server.ts:29-97` (`hydrateInventoryLevels`) | inventoryItem ids (30/batch) → inventoryLevels (25/item): quantities("available"), isActive, location.id | read_inventory; batch errors tolerated (warning in JobRun) |
| Q5 | `VariantInventoryState` | `inventoryWriter.server.ts:77-139` (`fetchVariantInventoryState`) | one variant's inventoryItem id + up to 250 levels (available, isActive, location.id) | Live re-read immediately before every stock write (CAS basis) |

**Customer/order/personal data: NOT read.** No query touches customers, orders,
checkouts, or any PII. The only staff-adjacent data is `sessionToken.sub` (Shopify
staff user id) stored on Activity/PrintJob rows (`app.print-labels.tsx:309,614,627`).
Session email/name fields exist in the Prisma `Session` model (standard library
storage) but are never displayed or exported by the app.

### 1.3 Webhooks (all inbound; none write to Shopify)

| Topic | Handler | Effect |
|-------|---------|--------|
| `app/uninstalled` | `webhooks.app.uninstalled.tsx:5-17` | Deletes our `Session` rows for the shop only. Nothing else. |
| `app/scopes_update` | `webhooks.app.scopes_update.tsx:5-22` | Updates the session's scope string. |
| `products/create`, `products/update` | `webhooks.products.create.tsx` / `.update.tsx` | `unauthenticated.admin(shop)` → refetch product (Q3) → replace cache rows. **Read-only against Shopify.** |
| `products/delete` | `webhooks.products.delete.tsx` | Deletes cached product/variants/levels from OUR DB. |
| `bulk_operations/finish` | stub, logs only | (Bulk API unused.) |
| `customers/data_request`, `customers/redact`, `shop/redact` | stubs, log + 200 (`webhooks.customers.*.tsx`, `webhooks.shop.redact.tsx`) | **Erase nothing — compliance gap** (`docs/DEPLOYMENT_GUIDE.md` A7, `docs/PROJECT_OVERVIEW.md` §18.1). |

Webhook registration happens at `shopify app deploy` time from the toml
(`shopify.server.ts:66` merely re-exports `shopify.registerWebhooks`; nothing calls
it — grep-verified). Dev toml declares 9 subscriptions; staging toml declares 7
(no `bulk_operations/finish`).

---

## 2. New fields / structures in the store (Phase 2)

**Answer: with the default configuration, the app writes ONLY Shopify's native
variant `barcode` field and the native variant SKU (`inventoryItem.sku`). It creates
no metafield values, no metaobjects, no tags, no notes, no collections, no price or
inventory changes, no theme/storefront changes, and no billing records.**

Verified piece by piece:

| Check | Evidence | Result |
|-------|----------|--------|
| Install hook (`afterAuth`) | `app/shopify.server.ts:27-53` | `seedShop` (our DB only: Shop row, 4 label sizes, 5 templates, settings, 5 counters — `seed.server.ts:8-175`); optional metafield definitions; fire-and-forget first `fullSync` (read-only). **Nothing else happens at install.** |
| Metafield definitions | `metafield-definitions.server.ts:24-95`, gated at `shopify.server.ts:30-32` by `ENABLE_VARIANT_METAFIELD_DEFINITIONS === "true"` | Code default: **OFF** (unset ≠ "true"). `.env.example:10-12` ships it **empty**, with a comment "Off by default". `docs/DEPLOYMENT_GUIDE.md:164`: "leave unset for client store". **Keep unset → zero metafield definitions created.** |
| toml metafield blocks | `shopify.app.toml:16-26` — both `[product_variant.metafields.app.*]` sections are **commented out** (CLI rejects them; preserved as documentation) | Inactive. |
| Metaobjects | grep — none | None. |
| Tags / notes / collections / prices | M1–M3 write only `barcode` / `inventoryItem.sku` / one inventory `available` quantity | None. |
| Theme / storefront | none | None. |
| App subscription / billing | none (`docs/PROJECT_OVERVIEW.md` §18.16) | None (custom-distribution apps cannot bill through Shopify anyway). |
| Our own data structures | All in **our Postgres** (`prisma/schema.prisma`), never in the store | The only "new" structures live in our database: `CachedProduct`, `CachedVariant`, `CachedInventoryLevel`, `PrintJob(+Lines)`, `Activity`, `JobRun`, `BurnedValue`, `Counter`, `Setting`, `SyncState`. |

### API scopes requested and why (what the merchant approval screen will say)

Both `shopify.app.toml:10` and `shopify.app.barcode-studio-staging.toml:10` request:

| Scope | Needed by | Used even in read-only phase? |
|-------|-----------|-------------------------------|
| `read_products` | Catalog sync (Q1–Q3), reports, print labels | YES |
| `write_products` | M1 barcode writes, M2 SKU writes (`productVariantsBulkUpdate` requires only write_products even for `inventoryItem.sku` — `barcodeWriter.server.ts:18`) | Requested at install, **held unused** while guards are off |
| `read_inventory` | `inventoryQuantity`, inventory levels (Q4, Q5) | YES |
| `write_inventory` | M3 stock editing only (`inventoryWriter.server.ts:16-17`) | Requested at install, held unused while `ALLOW_INVENTORY_WRITES` is off |

The approval screen therefore shows all four product/inventory permissions (read +
write products, read + write inventory) even on a read-only install. This is normal
(scope changes later require merchant re-approval, which the guide rightly avoids),
but tell the owner in advance so "write" on the consent screen doesn't surprise them.

---

## 3. Can existing data be overwritten or lost? (Phase 3)

### 3.1 Overwrite matrix — every write path

| Path | Can replace a NON-EMPTY existing barcode? | Non-empty SKU? | Conditions | Confirmation UI | Guard | Old value persisted after success? | Recommended production policy |
|------|-------------------------------------------|-----------------|------------|------------------|-------|-------------------------------------|-------------------------------|
| `generateForVariants` (default) — Generator, Print Labels, Missing report | **NO** — rows filtered to `!r.barcode` (`engine.server.ts:498-500`); also Print Labels submits only barcode-missing gids (`app.print-labels.tsx:1690-1696`) | n/a | Skips silently even if explicitly selected | Generator page: **no confirmation modal** (submits directly, `app.generator.tsx:255-261`); Print Labels: confirmation modal "Existing barcodes are never overwritten" (`app.print-labels.tsx:2074-2087`) | assertWriteAllowed + assertSafeToWrite (sync must have run; no sync running, `engine.server.ts:402-419`) + per-shop job lock (`claimWriteJob`, `:423-437`) | **NO** — Activity row stores only type + count (`engine.server.ts:384-394`); JobRun.params stores gids + force flag (`:479`) | ALLOW (after snapshot) |
| `generateForVariants` with `force:true` | **YES** | n/a | Only via engine call | none | same guards | NO | Disable / keep unreachable (see §7.4) |
| `regenerateOne` (`engine.server.ts:671-680`) | **YES** (calls generate with `force:true`) | n/a | **No UI caller exists today** (grep-verified) — dead code | none | same | NO | Remove or flag off before writes |
| `resolveDuplicates` keep-oldest (`engine.server.ts:559-630`) | **YES — replaces the barcode of every non-oldest duplicate row** (real values on real variants) | n/a | Only rows whose barcode appears on 2+ ACTIVE-product variants; oldest (by Shopify variant createdAt, `status.server.ts:22-30`) keeps it; the rest get fresh values | Browser `confirm()` per row: "Give this variant a fresh barcode? (The oldest variant keeps the current value.)" (`app.generator.duplicates.tsx:148-158`) | assertWriteAllowed + assertSafeToWrite + job lock | NO (Activity type "resolved" + count only) | ALLOW **with extra confirmation + snapshot**; this is the highest-risk path for a store with genuine legacy duplicates |
| `setBarcode` manual edit (`engine.server.ts:632-669`) | **YES — replaces any value** | n/a | New value must pass `validateValue` (code128 exact configured length, default 12) and not be used by ANY other variant (any status) or burned (`:644-661`) | Edit modal with Save (`app.generator.tsx:642-679`; Print Labels `editBarcode` modal); **no extra "this will replace" warning** | assertSafeToWrite + write guard (inside writeProduct). **Does NOT claim the per-shop job lock** — can run concurrently with a batch | **NO record at all** — setBarcode writes no Activity/JobRun row | ALLOW with care (single variant, reversible from snapshot); the uniqueness check is solid |
| `generateSkus` (default) | n/a | **NO** — filtered to `isSkuMissing` (null/blank) (`sku/engine.server.ts:401-404`) | Skips silently | Confirmation modal "Existing SKUs are never overwritten; the batch is all-or-nothing" (`app.sku-generator.tsx:466-487`) | guards + lock | NO (Activity "sku_generated" + count, `sku/engine.server.ts:315-326`) | ALLOW (after snapshot + notifying SKU consumers) |
| `generateSkus` with `force:true` / `generateAllMissingSkus` | n/a | YES (force) / NO (all-missing is missing-only, `sku/engine.server.ts:497-514`; feature button disabled `app.sku-generator.tsx:31`) | engine-level | none | guards | NO | Keep force unreachable |
| `setSku` manual edit (`sku/engine.server.ts:454-490`) | n/a | **YES — replaces any value** | Max 64 chars after trim; uniqueness trimmed+case-insensitive across ALL statuses + burned; own value = idempotent no-op (`:343-370`) | Edit modal (`app.sku-generator.tsx:489-528`); no replace warning | assertSafeToWrite + guard; **no job lock** | NO record | ALLOW with care; NOTE: adding a SKU where none existed can change other systems' behaviour (§5.2) |
| `setVariantStock` (stock cell) (`inventory/engine.server.ts:270-418`) | NO (barcode/SKU untouched) | NO | Writes ONE location's `available` (Odoo set-total semantics); refuses negative, no-stocked-location, CAS mismatch (`chooseStockTarget :101-131`); idempotency key; reason "correction" | Inline cell edit; error/success banner (`app.print-labels.tsx:394-428`) | **Triple guard** (`assertInventoryWriteAllowed`), checked BEFORE claiming a job (`:281`) | **YES** — Activity.meta stores previousQuantity, newQuantity, location (`inventory/engine.server.ts:211-226`) — the only write path with a full audit trail | Keep OFF initially; enable later if wanted (needs `write_inventory`) |
| Compensation restores (`engine.server.ts:246-305`; `sku/engine.server.ts:185-238`) | **YES** (writes pre-batch snapshot values back) | YES | Only on mid-batch failure; 3 retries per product; failure ⇒ `BatchDegradedError` + values that reached Shopify are burned (`BurnedValue` rows) | none (automatic) | write guard applies to restores too | JobRun.result lists affected {variantGid, NEW value, error} for degraded batches (`:543-556`) — old value only in memory | N/A (good design; verify degraded JobRuns are watched) |
| Sync / webhooks | **NO** — read-only against Shopify (`sync.server.ts` queries only; `webhookApply.server.ts` refetch + our-DB writes) | NO | — | — | — | — | Safe |

### 3.2 "Generate never overwrites existing barcodes or SKUs" — verdict

**CONFIRMED for every generate entry point reachable in the UI today** (barcode
`engine.server.ts:498-500`; SKU `sku/engine.server.ts:401-404`; both filter before
planning, and the filter is server-side, not just UI). **REFUTED as a blanket claim
about the app**: the engine accepts `force:true` (used by `regenerateOne`,
`engine.server.ts:676-679`), `resolveDuplicates` intentionally replaces existing
(non-oldest duplicate) barcodes, and manual `setBarcode`/`setSku` replace values.
The statement in the SKU generate modal ("Existing SKUs are never overwritten") is
true of *that button*, not of the app as a whole.

### 3.3 Can data be LOST (not just overwritten)?

- **By install:** no. Install writes nothing to Shopify (§2).
- **By sync:** no. Sync is read-only; the post-sync cleanup deletes only OUR cached
  rows (`sync.server.ts:291-366`), never store data. A failed sync never runs the
  cleanup (`:438-449` — deleteStale only after a complete run).
- **By generate/resolve/set:** the *previous* value is not recoverable from our
  systems after a successful write (§7.2) — overwrite without a prior snapshot is
  effectively data loss for the old value.
- **By compensation:** restores the exact pre-batch values; if compensation itself
  fails 3×, the batch is marked `degraded` and the old values may be lost — the
  JobRun.error/`result.affected` records what was written, not what was overwritten.
- **Counter burn:** values that reached Shopify on a failed batch are burned
  (`BurnedValue`) so they can never be handed to a different variant later
  (`engine.server.ts:283-294`) — good hygiene, but note a burned value that Shopify
  still holds (compensation failed) blocks nothing and confuses nothing.

---

## 4. Read-path fidelity (Phase 4)

### 4.1 Pagination completeness

- Products: cursor pages of 50 (`queries/catalog.ts:125`), loop `do/while` on
  `hasNextPage` (`sync.server.ts:264-287`). Variants per product: 10 in the page
  query, then `fetchAllVariants` follows variant pagination to the end
  (`sync.server.ts:57-77`) — a product with 200 variants is fully fetched
  (20 extra pages). Webhook refetch does the same (`webhookApply.server.ts:30-77`).
- **Failed page:** any GraphQL/network failure throws out of `runSync` →
  `fullSync` marks the JobRun `failed` and never runs `deleteStale` or updates
  `lastFullSyncAt` (`sync.server.ts:438-449`). **A partial sync is never treated as
  complete**; already-flushed pages stay cached (they are correct data).
  `assertSafeToWrite` additionally refuses writes until `lastFullSyncAt` exists and
  no sync is running (`engine.server.ts:402-419`).
- **Post-sync cleanup deletes only OUR rows** — `deleteNotSeen` streams our table
  ids and deletes ids not seen in the run (`sync.server.ts:335-366`); per-product
  variant prune likewise (`:236-257`). Inventory-level read failures skip level
  pruning and keep old level rows (`:300-318`).
- Products with zero variants: product row cached, no variant rows — fine.

### 4.2 Draft and archived products

The catalog query sends **no status filter** for a full sync
(`sync.server.ts:401` — `filterQuery = null`). Whether Shopify's `products` query
returns draft/archived products by default is **UNVERIFIED from the repo**: the
2026-07 docs list `status` filter values with "active Default" annotated, yet the
docs' own no-filter example response contains draft/unpublished fixture products.
**Settle it empirically at first sync** (§9.3 step V3 — compare per-status counts).
The app is prepared either way: `CachedVariant.status` holds the parent product
status and duplicates are computed over ACTIVE only (`status.server.ts:22-30`), so
archived duplicates won't nag staff, but a variant whose barcode exists on an
archived variant still blocks reuse (taken set = ALL statuses,
`takenSet.server.ts:12-49`).

### 4.3 Barcode/SKU string fidelity

- **Preserved exactly**: `mapVariant` passes `variant.barcode ?? null` and
  `variant.sku ?? null` straight through (`catalog/map.server.ts:108-110`) — no
  trimming, no case change, no normalization on read. Very long values: no read-side
  limit. Non-ASCII: stored fine; **PDF rendering is Helvetica-only, non-Latin
  characters become `?`** (`docs/PROJECT_OVERVIEW.md` §18.12); on-screen SVG preview
  handles what bwip-js handles.
- **Empty string vs null:** generator/status "missing" counts `barcode IS NULL`
  only (`status.server.ts:73-74`) while Print Labels' `withBarcode` count uses
  `barcode: { not: "" }` (`printLabels.server.ts:110`) — a variant with barcode `""`
  would be "missing" on one page and "not missing" on the other. SKU missing treats
  null AND blank as missing (`sku/status.shared.ts:15-17`). Cosmetic inconsistency;
  Shopify normally returns null for an unset barcode.
- **Multiple barcodes:** the pinned API version is **2026-07**
  (`app/shopify.server.ts:16`; `queries/catalog.ts:1-16` documents the choice).
  Verified against the live 2026-07 schema docs (2026-11-28): `ProductVariant` has a
  **single `barcode` (String)** field; there is no `barcodes` connection in 2026-07.
  If a variant carries several barcodes (entered via newer tooling), our reads see
  only the single `barcode` value and our writes replace it. **UNVERIFIED** which of
  several barcodes the single field returns (presumably the primary) — check one
  such variant during read-only verification if any exist.

### 4.4 How "missing", "duplicate", "invalid" are computed — supplier-barcode risk

- **missing** = `barcode IS NULL` (`status.server.ts:73-74`).
- **duplicate** = same barcode on 2+ variants of **ACTIVE** products
  (`status.server.ts:22-30`; report twin `reports/rows.server.ts:42-47`).
- **invalid** = `validateValue(barcode, config)` fails — for code128 this is now
  **variable length + printable-ASCII only** (`validate.shared.ts`); the shop's
  configured `barcodeLength` (4–20, default 12: prefix "99" + 10 digits,
  `seed.server.ts:139-142,162`) is the GENERATION length only and is no longer
  enforced against existing values. **(Changed 2026-11-30: previously an
  exact-length check, which misreported supplier barcodes.)**

**Consequence for real SmokeTime supplier barcodes (post-fix):**

| Supplier format | Length | Verdict |
|---|---|---|
| UPC-A | 12 | valid |
| EAN-13 | 13 | **valid** (renders as Code128; the EAN-13 checksum is NOT checked for shop-type code128) |
| ITF-14 | 14 | **valid** (renders as Code128) |
| 8-digit SmokeTime codes (e.g. 16233397) | 8 | **valid** — the case that triggered the fix |
| Any-length ASCII text | varies | valid |
| Empty or non-ASCII (accents, tabs) | — | **reported INVALID** |

EAN-13/ITF-14/8-digit barcodes no longer appear in the Reports → invalid tab and
no longer carry an "Invalid" badge on Print Labels (`barcode/status.shared.ts:3-9`).
Values with characters outside printable ASCII still fail validation, and the
renderer degrades those to a "Barcode unavailable" placeholder
(`barcodeVector.server.ts`) if one slips through. `setBarcode` now accepts
supplier-length values, so staff can re-enter them. Uniqueness is unchanged:
the taken set (all statuses + `BurnedValue`) still blocks reuse, and duplicate
detection is still ACTIVE-variant, exact-value — relaxing length cannot create
duplicates.

### 4.5 CSV/report exports

- Barcode column is Excel-safe: rendered as `"=""value"""` formula text + UTF-8 BOM
  (`reports/csv.server.ts:7,21-24`), preventing scientific-notation/leading-zero
  corruption for barcodes.
- **The SKU column (index 4) is NOT formula-protected** (`api.reports.export.tsx:54`
  protects only `{ barcodeColumnIndexes: [5] }`) — purely numeric SKUs with leading
  zeros can be mangled by spreadsheet auto-conversion. Import as text if SKUs matter.
- Exports cover **filtered subsets only** (missing / duplicates / invalid / summary —
  `reports/rows.server.ts:11,77-90`). **There is no export of ALL current
  barcode/SKU values** — see §7.3 for the backup story.

### 4.6 Sync and webhooks never write to Shopify

Confirmed in code: `sync.server.ts` issues only Q1/Q2/Q4 through the query-only
client; `webhookApply.server.ts` issues only Q3/Q4; the products webhook handlers use
`unauthenticated.admin` **for reads** (`webhooks.products.create.tsx:31-33`,
`webhooks.products.update.tsx:31-33`). The only `admin.graphql` mutation call sites
in the whole tree are M1–M4 (§1.1; grep for `mutation` over `app/`).

---

## 5. Blast radius beyond our app (Phase 5)

### 5.1 What a batch of N variants causes on the store

- Writes are grouped per product: **P products touched ⇒ P
  `productVariantsBulkUpdate` calls** (one per product, sequential,
  `engine.server.ts:232-244`). Each successful call fires Shopify's `products/update`
  event **to every app/integration subscribed** (n8n, Odoo connector, B2B catalog,
  label printers, feeds) — typically one event per product, i.e. **P events for a
  P-product batch** (plus possible inventory-related events for SKU writes, since the
  SKU lives on the inventory item — **UNVERIFIED** exactly which extra topics fire;
  assume `inventory_items`-adjacent events for M2).
- **Self-amplification:** our own app is subscribed to `products/update` too, so each
  write triggers one product refetch (Q3 + level hydration) by our webhook handler —
  extra read traffic, converging to truth, no writes.
- Rate limits: the client is throttle-aware with backoff
  (`shopify/client.server.ts:104-248`); batches are sequential per product; large
  batches (>50 products) track progress on a JobRun (`engine.server.ts:31-32,524-531`).
  A very large batch is therefore slow but not bursty.

### 5.2 The opposite direction — adding values where none existed

Adding a SKU or barcode to variants that had none can **change behaviour** of other
systems: an n8n lookup that previously fell back to title/handle matching now matches
and branches differently; an Odoo sync may start mapping variants it previously
skipped; a B2B catalog may start exposing codes; POS scanning by barcode starts
hitting the new codes. Treat the first write batch as a behavioural change for
downstream consumers, not just a data change.

### 5.3 Questions to ask the SmokeTime team (who must be told before the first write)

1. Which n8n workflows read variant SKU or barcode (wholesaler order flows were
   mentioned)? What happens when a variant that had **no** SKU/barcode gains one?
2. Does the Odoo integration key on SKU, barcode, or both? Is there a nightly/triggered
   sync that will react to `products/update` events?
3. Does the B2B catalog app (or its app proxy) display/look up SKU/barcode? Will new
   codes appear in the catalog automatically?
4. Are any label-printing apps or hardware (thermal printers, POS scanners) bound to
   existing barcodes? Who scans what, and where (POS in-store vs warehouse)?
5. Any marketplaces/feeds (Google/Meta/Amazon) fed from SKU or barcode? Are supplier
   EAN-13s used in any feed (they must NOT be replaced — see §4.4)?
6. Are there scheduled bulk jobs (other apps or scripts) that also edit
   products/variants, i.e. could race our writes or vice versa?
7. Who should be on the notification list for "we are about to write barcodes to
   variants on product X" (one person who can stop us)?
8. Does anything subscribe to `products/update` webhooks that we should watch during
   the test window (their logs/queues)?

---

## 6. Production safety controls (Phase 6)

### 6.1 Env flags — code defaults vs recommended first-install values

| Flag | Code default (unset) | Meaning | `.env.example` value | Recommended for SmokeTime first install |
|------|----------------------|---------|----------------------|------------------------------------------|
| `ALLOW_SHOPIFY_WRITES` | **ALLOWED** (refusal only when exactly `"false"` — `barcodeWriter.server.ts:32`) | Global kill switch for M1/M2 (and, via the chain, M3) | **`"true"`** (`.env.example:20`) ⚠️ | **`"false"`** — set it explicitly; do NOT copy `.env.example` blindly |
| `WRITE_ALLOWED_SHOPS` | empty | Per-shop allowlist (comma-separated, lowercased, trimmed — `:37-44`). **Empty ⇒ NO shop may write** (empty list never `includes` the domain) | `""` (`.env.example:22`) | **empty** (read-only phase); later exactly `smoketime-domain.myshopify.com` |
| `ALLOW_INVENTORY_WRITES` | OFF (must be exactly `"true"`) | Opt-in for stock edits (M3) on top of both guards above (`inventoryWriter.server.ts:44-52`) | `""` (`.env.example:31`) | **unset** |
| `ENABLE_VARIANT_METAFIELD_DEFINITIONS` | OFF (must be exactly `"true"`) | Creates the 2 `$app` metafield definitions at install/re-auth (M4) — **not** behind the write guard | `""` (`.env.example:12`) | **unset** |
| `PRINT_IN_PAGE` | unset ⇒ ON in dev, OFF in production (`printInPageFlag.server.ts:8-13`) | In-admin print/PDF flow | `""` | unset (off in prod) is fine; setting `"false"` is an explicit belt-and-braces |
| `PERF_LOG` | unset ⇒ off | Dev-only timing logs | commented out | unset |
| `SCOPES` | required | Must equal toml scopes | `"read_products,write_products,read_inventory,write_inventory"` | keep as-is |
| `SHOPIFY_APP_URL` / `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` / `DATABASE_URL` | required | App identity + DB | placeholders | real values (secret never in files) |

### 6.2 Kill-switch behaviour

- The guard is evaluated **per request** directly from `process.env`
  (`barcodeWriter.server.ts:31-46`) — no caching in code.
- BUT Node populates `process.env` at process start: a changed value reaches the
  running server only after a **restart**. On Railway, changing a variable triggers a
  redeploy/restart automatically (so effectively immediate); elsewhere restart
  manually. `docs/DEPLOYMENT_GUIDE.md:252-253` says "set … and restart";
  `docs/PROJECT_OVERVIEW.md:370` says the same for `PRINT_IN_PAGE`. (The
  `.env.example:43-44` comment "no deploy needed for the env change to take effect on
  the next request" is only true because Railway restarts on variable change.)
- **Is there ANY way to write while the guard says no?** No, for M1–M3: each writer
  calls its assert first and there is exactly one call site per mutation
  (grep-verified). The exceptions to know: (a) M4 (metafield definitions) ignores the
  guard entirely — it is gated only by its own flag; (b) the guard reads env at
  process start, so a stale process can keep writing with old settings until
  restarted; (c) the guard is app-side — the Shopify token itself retains
  `write_products`/`write_inventory` for the app's lifetime.

### 6.3 What happens at install / uninstall

- **Install (`afterAuth`, `shopify.server.ts:27-53`):** seed rows in OUR DB (idempotent —
  never overwrites existing rows or resets counters, `seed.server.ts:5-7`); optional
  M4 (off by default); first `fullSync` fire-and-forget (read-only, JobRun-tracked);
  webhook subscriptions are whatever `shopify app deploy` pushed from the toml.
  Re-auth re-runs the same idempotent sequence.
- **Uninstall:** `app/uninstalled` deletes only `Session` rows
  (`webhooks.app.uninstalled.tsx:12-14`). Shop, cached catalog, print jobs,
  activities, burned values, counters **remain in our Postgres indefinitely**. The
  privacy/compliance handlers (`customers/data_request`, `customers/redact`,
  `shop/redact`) are **logging stubs — they erase nothing**
  (`webhooks.customers.*.tsx`, `webhooks.shop.redact.tsx:4-10`). Flagged in
  `docs/DEPLOYMENT_GUIDE.md` (A7: "SHOULD FIX before client store") and
  `docs/PROJECT_OVERVIEW.md` §18.1. For SmokeTime: acceptable for a pilot with the
  owner's knowledge; must be fixed before any store with real customer data relies on
  the app, and the data-retention story should be in the install agreement.

### 6.4 Unauthenticated surfaces

- `/print/:jobId`, `/pdf/:jobId`, `/print-raw/:jobId` are token-gated: HMAC-SHA256
  over `{shop, jobId, exp}` signed with `SHOPIFY_API_SECRET`, **600 s TTL**, constant-
  time compare, token shop+jobId must match the DB row
  (`labels/printToken.server.ts:10,37-49,63-100,56-61`; verified in all three routes).
  Links are generated per job at print time only. (Note: these responses carry no CSP
  header — `docs/PROJECT_OVERVIEW.md` §18.13 — token is the only gate.)
- Every `/app/*` and `/api/*` route calls `authenticate.admin` (grep-verified,
  §audit). `/healthcheck` returns "ok" only (`healthcheck.tsx:1-6`). Webhook routes
  verify HMAC via `authenticate.webhook`. **No unauthenticated route exposes store
  data.**

---

## 7. Dry-run and rollback (Phase 7)

### 7.1 Can you see what Generate would assign, without writing and without consuming counters?

**Not today, per-variant.** The planning step (`planAssignments`,
`engine.server.ts:100-169`) is pure *given an allocator*, but:

- `allocateBlock` is an atomic `UPDATE "Counter" SET next = next + n … RETURNING`
  (`sequence.server.ts:38-48`) — **calling the real planner consumes counter
  numbers**. There is no plan-only route: the generator's only actions are
  `generate` / `set` / `validate` (`app.generator.tsx:124-173`); nothing invokes
  `planAssignments` with a fake allocator.
- The closest existing previews: the **Settings page "next value" preview**
  (`settings.server.ts:243,249` — pure read of the counter, does NOT allocate) and
  the print flow's `prepare-print` (no counter allocation when prepare-only,
  `app.print-labels.tsx:468-472`).
- Collision-gap detail: on success, numbers consumed by allocation but skipped due
  to collisions are neither released nor burned (gaps) — the counter never goes
  backwards on success (`releaseBlock` only succeeds at the tip,
  `sequence.server.ts:57-68`).

So a true dry-run = read the counter + config and compute `prefix +
padStart(padding, n)` per selected missing variant — arithmetic you can do from the
Settings page's "next value" preview (first missing variant gets exactly that
value, subsequent ones +1 each, skipping taken values). A code-level dry-run report
is proposed in §7.4.

### 7.2 Rollback story after a successful batch

**There is no stored record of the previous values.** After a successful write:

- `Activity` rows store only `type` + counts (barcode `engine.server.ts:384-394`;
  SKU `sku/engine.server.ts:315-326`); manual `setBarcode`/`setSku` write **no**
  Activity/JobRun rows at all.
- `JobRun.params` stores the variant gids + force flag (`engine.server.ts:479`);
  `JobRun.result` stores counts (or affected **new** values on degraded runs).
- The pre-batch snapshot used for compensation lives **in memory only**
  (`engine.server.ts:217`, `sku/engine.server.ts:161`).
- Our `CachedVariant` rows are overwritten by `updateCache`
  (`engine.server.ts:308-311`) and then again by the products/update webhook
  refetch — the old values vanish from our systems.
- Exception: stock edits DO persist before/after in `Activity.meta`
  (`inventory/engine.server.ts:211-226`), and PrintJob lines snapshot the values
  **at print time** (only for variants actually printed).

Practical rollback sources after a successful barcode/SKU write: (1) the pre-write
snapshot you took (§9.1 — make it mandatory), (2) Shopify Admin's product update
history / activity log (manual, per product), (3) Shopify's own product CSV export
taken before the write. Without one of these, old values are unrecoverable.

### 7.3 Backup export of CURRENT values for ALL variants

- **No app export covers all variants** — the Reports CSV tabs are subsets
  (missing = barcode-null only, duplicates, invalid; summary = aggregates)
  (`reports/rows.server.ts:11,77-90`, `api.reports.export.tsx:17-56`).
- The data DOES exist: after a successful sync, every variant's current `sku` +
  `barcode` is in our Postgres (`CachedVariant`). **Read-only backup (recommended):**
  `psql "$DATABASE_URL" -c 'COPY (SELECT "shopId","gid","productGid","title","sku","barcode","status" FROM "CachedVariant" ORDER BY "gid") TO STDOUT WITH CSV HEADER' > barcode-backup-$(date +%F).csv`
  (plus a `pg_dump` if you want full DB restore capability). This is a DB read — it
  touches nothing in Shopify. Whether draft/archived variants are in that backup
  depends on §4.2 (verify counts first).
- Also take Shopify's own **Products CSV export** from Admin (contains SKU + Barcode
  columns for all products) — it is store-side truth and independent of our sync.

### 7.4 Proposed safeguards (smallest set — NOT implemented, for approval)

1. **Mandatory pre-write snapshot** (process, no code): the §9.1 export + Shopify
   CSV, stored dated, before the allowlist is ever populated.
2. **`MAX_BATCH_VARIANTS` env cap** in `generateForVariants`/`generateSkus` (refuse
   above e.g. 50 per batch). Today the only caps are client-side: select-all ≤ 500
   products (`app.print-labels.tsx:1435-1437`) and print caps (2000 labels/job);
   the generator's "Select all N matching filter" (`app.generator.tsx:593-600`) has
   **no cap**.
3. **`ALLOW_OVERWRITE_PATHS=false` env flag** disabling `resolveDuplicates`,
   `setBarcode`/`setSku` replacement of non-empty values, and `regenerateOne`
   (the paths from §3.1 that CAN overwrite) for the first weeks.
4. **Dry-run report**: a `plan` intent that runs `planAssignments` with a fake
   allocator (the engine is already shaped for it — injectable `EngineDeps`,
   `engine.server.ts:58-68`) and returns variant → planned value without touching
   Shopify or the counter.
5. **Persist previous values in `Activity.meta`** on every successful write (the
   column already exists, `prisma/schema.prisma:182` — stock_set already uses it).

---

## 8. Risk register

| # | Risk | Severity | Evidence | Mitigation | Must-fix before writes? |
|---|------|----------|----------|------------|--------------------------|
| R1 | First write batch succeeds → previous values unrecoverable (no persisted snapshot) | **HIGH** | §7.2: Activity stores counts only; snapshot in memory | Pre-write snapshot export (§9.1) + Activity.meta change (§7.4.5) | YES (process); code change strongly recommended |
| R2 | `resolveDuplicates` replaces real duplicate barcodes; SmokeTime legacy duplicates may be intentional | **HIGH** | `engine.server.ts:559-630`; `confirm()` is easy to click through | Policy: do not run resolve until duplicates are reviewed with the team; §7.4.3 flag | YES (policy/flag) |
| R3 | Webhook `api_version = "2027-01"` — not a released API version (latest stable 2026-07, RC 2026-10 as of 2026-11-28) → deploy/webhooks may fail | **HIGH** (install-blocking) | `shopify.app.toml:29`, `shopify.app.barcode-studio-staging.toml:15`; version list on shopify.dev | Set both tomls to `2026-07` (matches `ApiVersion.July26`); already flagged as A3 in `docs/DEPLOYMENT_GUIDE.md:53` | YES (before `shopify app deploy`) |
| R4 | `.env.example` ships `ALLOW_SHOPIFY_WRITES="true"`; unset also means allowed — a blind copy or omission re-enables writes | **MEDIUM** | `.env.example:20`; `barcodeWriter.server.ts:32` | Set `"false"` explicitly in every environment; add to runbook checklist | YES (config) |
| R5 | OAuth redirect mismatch: tomls register `/api/auth` but the auth route is `/auth/*` — install may fail on the callback | **MEDIUM** (install-blocking if real) | `shopify.app.toml:68`; `auth.$.tsx`; `docs/PROJECT_OVERVIEW.md` §18.9/§20.4 | Prove a fresh install on staging first; fix redirect_urls if it fails | YES (verify on staging) |
| R6 | Metafield-definition mutation (M4) bypasses the write guard | LOW (flag off by default) | `metafield-definitions.server.ts:28-58`; `shopify.server.ts:30-32` | Keep `ENABLE_VARIANT_METAFIELD_DEFINITIONS` unset; longer term put it behind the guard | NO (config); YES before multi-store |
| R7 | Compliance handlers are stubs; uninstall leaves all shop data in our DB | MEDIUM (legal) | `webhooks.app.uninstalled.tsx:12-14`; redact stubs | Inform owner of retention; implement deletion before wider rollout (guide A7) | NO for pilot; YES before App Store/other stores |
| R8 | ~~"Invalid" report flags valid supplier EAN-13/ITF-14 barcodes → staff pressure to "fix"~~ **RESOLVED 2026-11-30**: Code128 validation is now any-length + printable-ASCII (`validate.shared.ts`); supplier barcodes of any length are valid | ~~MEDIUM~~ resolved | `validate.shared.ts` (`validateValue`) | Done — only empty/non-ASCII values are invalid now (§4.4) | NO (fixed) |
| R9 | Stuck `JobRun` "running" after crash blocks writes/settings (shared lock) | MEDIUM | `docs/DEPLOYMENT_GUIDE.md` A5; `claimWriteJob` | SQL fix documented (guide §12); watch JobRuns week 1 | NO (known workaround) |
| R10 | Adding SKUs to variants that had none changes downstream system behaviour (n8n/Odoo/B2B) | MEDIUM | §5.2 | Notify before first write (§5.3); first batch = barcode-missing variants only, defer SKU generation | YES (notification) |
| R11 | `setBarcode`/`setSku` bypass the per-shop job lock (can run concurrent with a batch) | LOW | `engine.server.ts:632-669`; `sku/engine.server.ts:454-490` (no `claimWriteJob`) | Accept for pilot (single-user); note for future fix | NO |
| R12 | SKU column in CSV export not formula-quoted → leading-zero numeric SKUs mangled in Excel | LOW | `api.reports.export.tsx:54` (only index 5 protected) | Import CSVs as text; or use SQL backup | NO |
| R13 | Whether drafts/archived products are synced is unverified → backup completeness and missing-counts could be off | MEDIUM (verification gap) | §4.2 | §9.3 step V3 count comparison settles it | YES (verify before relying on backup) |

---

## 9. RUNBOOK for SmokeTime (copy-pasteable)

> Audience: the person doing the install. Everything here is either a dashboard
> action or a read-only command. Nothing below writes to Shopify until §9.4.

### 9.1 Pre-flight checklist (before install)

- [ ] Confirm with seniors: app + toml to use (R3 fixed: webhook `api_version` =
      `2026-07` in **both** tomls), production app exists in the Dev Dashboard,
      Railway service + Postgres created, `prisma migrate deploy` ran
      (`docs/DEPLOYMENT_GUIDE.md` §5–8).
- [ ] Railway env vars set EXACTLY (§6.1):
      `ALLOW_SHOPIFY_WRITES=false`, `WRITE_ALLOWED_SHOPS=` (empty),
      `ALLOW_INVENTORY_WRITES` unset, `ENABLE_VARIANT_METAFIELD_DEFINITIONS` unset,
      `PRINT_IN_PAGE` unset (off in prod), `NODE_ENV=production`.
- [ ] Replicas = 1 (in-process jobs/caches — guide §6).
- [ ] `/healthcheck` returns `ok` on the deployment domain.
- [ ] **Backup A — store side:** Shopify Admin → Products → Export (all products,
      CSV). Keep the file. Contains SKU + Barcode for every product.
- [ ] **Who to notify (§5.3):** n8n owners (wholesaler flows), Odoo sync owner,
      B2B catalog owner, POS/label-printing owner — "we are installing a barcode app
      read-only; writes will start only after your OK, on product X, at date Y."
- [ ] Scopes note for the store owner: the approval screen will list
      *read + write products, read + write inventory* — writes stay switched off in
      the app until we say so.
- [ ] If the store uses a corporate firewall/IP allowlist for outbound webhooks or
      admin embeds, allowlist the Railway domain (no Shopify-side IP allowlist exists
      for custom apps).

### 9.2 Read-only install

1. Dev Dashboard → app → Distribution → create install link for the exact
   `*.myshopify.com` domain; the **store owner** clicks it and approves.
2. Watch Railway logs: `afterAuth` runs (seed + first sync starts, fire-and-forget).
3. In the app Dashboard, watch the sync badge until it finishes (auto-refreshes;
   JobRun page shows progress). If it fails: JobRun error is shown; press Resync.
   **Nothing has been written to Shopify at any point in this phase.**

### 9.3 Read-only verification (do all of this BEFORE any write)

- [ ] **V1 — counts:** App Dashboard header shows cached products/variants. Compare:
      Shopify Admin → Products → filter Status = Active → count; repeat for Draft
      and Archived. If our total matches Active-only, drafts/archived are NOT synced
      (§4.2) — record that and re-check expectations for missing counts and backups.
- [ ] **V2 — 20 random variants, field by field:** pick 20 variants across different
      products (include one with a long/non-ASCII title if any). For each, compare
      the app's Generator row (SKU, Barcode, Price, Stock) against Shopify Admin →
      product → variant. All must match exactly, including leading zeros in barcodes.
- [ ] **V3 — statuses:** In the app, Reports → Duplicates count should equal the
      duplicates you can find in Admin (same barcode on 2+ active-product variants).
      Reports → Missing should equal variants with no barcode (subject to V1).
- [ ] **V4 — no new structures:** Shopify Admin → Settings → Custom data →
      confirm there are NO new metafield definitions named "Pacific Smoke SKU" or
      "Valor SKU" (M4 must not have run).
- [ ] **V5 — no unexpected product changes:** Shopify Admin → Analytics → or simply
      open 3–5 random products → Activity/History tab: no edits by the app
      (read-only phase makes none).
- [ ] **V6 — take the app-side backup now** (after a successful sync):
      ```bash
      psql "$DATABASE_URL" -c 'COPY (SELECT "shopId","gid","productGid","title","sku","barcode","status" FROM "CachedVariant" ORDER BY "gid") TO STDOUT WITH CSV HEADER' \
        > barcode-snapshot-$(date +%F).csv
      ```
      Verify the row count equals the app Dashboard's variant count. Store with
      Backup A. This file is your rollback source (§7.2).

### 9.4 Enabling writes and the first 3–5 test variants

- [ ] Notify everyone on the §5.3 list: "first write happens today on product X".
- [ ] Pick the test set: a **low-risk product** (few orders, not synced to Odoo
      feeds if avoidable) with **3–5 variants that are MISSING a barcode** (Barcode
      Generator → filter "Missing"). Never include variants with existing supplier
      barcodes.
- [ ] Railway: set `WRITE_ALLOWED_SHOPS=<shop-domain>.myshopify.com` and
      `ALLOW_SHOPIFY_WRITES=true` (restart happens automatically). Keep
      `ALLOW_INVENTORY_WRITES` unset.
- [ ] In Barcode Generator, select exactly those variants → Generate. Expected
      result banner: "Generated 3 barcode(s)" (or however many). The app writes
      only the empty barcodes; existing barcodes on other variants of the same
      product are untouched by the same mutation (only selected gids are in the
      call — `engine.server.ts:232-240`).
- [ ] **Post-write verification (per test variant):** Shopify Admin → product →
      variant: Barcode now shows the generated value (prefix `99…` by default);
      SKU unchanged; price/stock/options unchanged. Compare against the Settings →
      "next value" preview you noted before clicking (values should be sequential
      from it).

### 9.5 Watching for webhook side effects (first 24–48 h after first write)

- [ ] n8n execution history for the wholesaler workflows: any new runs triggered by
      `products/update` on the test product? Did they behave?
- [ ] Odoo sync logs for the test product (new mapping? errors?).
- [ ] B2B catalog: does the test product show the new barcode anywhere?
- [ ] Our own Railway logs: watch for `Applied products/update for … product …`
      lines (our webhook refetches of our own writes — expected) and any 5xx.
- [ ] JobRun page: the `barcode_generate` job shows `done`; if it ever shows
      `degraded`, STOP and read `result.affected` (which variants got which values).

### 9.6 Kill-switch drill (do it once, while read-only, so you know it works)

1. Temporarily set `WRITE_ALLOWED_SHOPS=<shop-domain>.myshopify.com` with
   `ALLOW_SHOPIFY_WRITES=true` (as in §9.4), pick one missing-barcode variant in the
   Generator, press Generate, confirm it writes. (Optional but recommended on a
   scratch/test product; skip if you'd rather not write at all — then instead just
   verify the refusal below.)
2. Set `ALLOW_SHOPIFY_WRITES=false` (Railway restarts the service).
3. Try the same Generate again → the banner must show
   **"Blocked: Shopify writes are disabled (ALLOW_SHOPIFY_WRITES=false)…"**
   (`barcodeWriter.server.ts:33-36`). That is your kill switch working.
4. Also verify the Dashboard write-guard badge flips to off
   (`reports/metrics.server.ts:103-105`).

### 9.7 Rollback steps (after a write you regret)

1. **Stop the bleeding:** Railway → set `ALLOW_SHOPIFY_WRITES=false` (and empty
   `WRITE_ALLOWED_SHOPS`). Wait for restart. Confirm the "Blocked" banner (§9.6).
2. **Identify scope:** our JobRun rows (`type` in barcode_generate/barcode_resolve/
   sku_generate; `result.generated`) + Activity rows tell you the batch and count;
   the burned values table lists compensated values. Manual `setBarcode`/`setSku`
   have NO rows (§3.1) — hence the snapshot.
3. **Restore values:** open the pre-write snapshot (§9.1 Backup A / §9.3 V6) and, for
   each affected variant, restore the old value. Fastest routes:
   - few variants: Barcode Generator → Edit modal per variant (paste old value; note
     the length rule, §4.4 — an old EAN-13 needs configured length 13 first), or
     Shopify Admin → variant → Barcode field directly;
   - many variants: Shopify Admin → Products → Import (CSV) with the store-side
     backup A corrected to the old values (barcode/SKU columns), or a bulk edit.
4. **Tell the downstream systems** (§5.3) that product data was reverted — their
   syncs will fire again on the revert writes.
5. **Post-mortem note:** record which path caused it (generate never overwrites —
   if values vanished it was resolve/manual/force, §3.1) and apply §7.4.3 (disable
   overwrite paths) before re-enabling writes.

---

## 10. Open questions for my seniors (max 8)

1. **Dry-run/backup code changes:** approve §7.4 (batch cap, overwrite-off flag,
   dry-run report, Activity.meta old-value persistence) before the first write, or
   accept process-only safeguards (snapshot + notification)?
2. **R3/R5:** confirm the production app/toml and fix webhook `api_version` to
   2026-07 and the redirect-URL pairing — has a fresh install ever been proven end-
   to-end on the Railway domain (staging)?
3. **Duplicate policy for SmokeTime:** are legacy duplicate barcodes intentional
   (e.g. same product in two locations)? If not, who signs off before anyone uses
   "Resolve"?
4. **Configured barcode length: RESOLVED (2026-11-30)** — Code128 validation no
   longer enforces the configured length; keep it at 12 for *generated* values
   (UPC-A-compatible) and supplier barcodes of any length are accepted (§4.4).
5. **SKU generation scope:** is adding SKUs to variants that had none actually
   wanted by n8n/Odoo/B2B (§5.2), or should SKU writes stay disabled for SmokeTime?
6. **Compliance:** is the stub `shop/redact` + data-retention-after-uninstall
   behaviour acceptable for this store, and when must real deletion land (guide A7)?
7. **Sync scope verification:** if §9.3 V1 shows drafts/archived are NOT synced, do
   we accept missing-counts/backup blind spots for those products?
8. **`regenerateOne`/`undoVariantStock`/`generateAllMissingSkus` dead code:** remove
   or keep behind flags before real users get the app?

---

*Prepared as analysis only. No application code, Shopify data, or configuration was
changed while producing this document.*
