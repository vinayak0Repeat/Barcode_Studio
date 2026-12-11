import "@shopify/ui-extensions/preact";
import {render} from "preact";
import {useCallback, useEffect, useState} from "preact/hooks";

const API_ENDPOINT = "/api/product-barcode-action";

const HINT_KEYS = {
  catalog_sync_pending: "hint_catalog_sync_pending",
  catalog_sync_running: "hint_catalog_sync_running",
  write_job_running: "hint_write_job_running",
  write_guard_refusal: "hint_write_guard_refusal",
  unsupported_barcode_format: "hint_unsupported_barcode_format",
  product_not_found: "hint_product_not_found",
  no_variants: "hint_no_variants",
  no_variants_selected: "hint_no_variants_selected",
  invalid_variant_gids: "hint_invalid_variant_gids",
  catalog_refresh_failed: "hint_catalog_refresh_failed",
  shopify_api_error: "hint_shopify_api_error",
  write_failed: "hint_write_failed",
  unexpected_error: "hint_unexpected_error",
  network_error: "hint_network_error",
};

async function callApi(payload) {
  const response = await fetch(API_ENDPOINT, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify(payload),
  });
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (body && body.ok) {
    return body;
  }
  throw {
    code: body?.error?.code ?? (response.ok ? "unexpected_error" : "network_error"),
    message: body?.error?.message ?? "Request failed.",
  };
}

export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const {i18n, close, data} = shopify;
  const t = (key, options) => i18n.translate(key, options);
  const productGid = data?.selected?.[0]?.id;

  const [phase, setPhase] = useState("loading");
  const [product, setProduct] = useState(null);
  const [counts, setCounts] = useState(null);
  const [variants, setVariants] = useState(null);
  const [selected, setSelected] = useState({});
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const applyVariants = useCallback((list) => {
    setVariants(list);
    // Default selection: every variant that is missing a barcode, so the
    // one-click "generate all missing" flow still works. Variants that
    // already have a barcode are never selectable (never overwritten).
    const next = {};
    for (const variant of list) {
      if (!variant.hasBarcode) {
        next[variant.gid] = true;
      }
    }
    setSelected(next);
  }, []);

  const loadStatus = useCallback(async () => {
    setPhase("loading");
    setError(null);
    try {
      const body = await callApi({operation: "status", productGid});
      setProduct(body.product);
      setCounts(body.counts);
      applyVariants(Array.isArray(body.variants) ? body.variants : []);
      setPhase("ready");
    } catch (err) {
      setError(err);
      setPhase("error");
    }
  }, [productGid, applyVariants]);

  const generate = useCallback(async () => {
    const variantGids = (variants ?? [])
      .filter((variant) => !variant.hasBarcode && selected[variant.gid])
      .map((variant) => variant.gid);
    if (variantGids.length === 0) {
      return;
    }
    setPhase("running");
    setError(null);
    try {
      const body = await callApi({
        operation: "generate",
        productGid,
        variantGids,
      });
      setResult(body);
      if (body.counts) {
        setCounts(body.counts);
      }
      if (Array.isArray(body.variants)) {
        // Refreshed list: the variants that were just generated now show up
        // as already having a barcode (disabled, with its value).
        setVariants(body.variants);
      }
      setSelected({});
      setPhase("success");
    } catch (err) {
      setError(err);
      setPhase("error");
    }
  }, [productGid, variants, selected]);

  useEffect(() => {
    if (productGid) {
      loadStatus();
    } else {
      setError({code: "product_not_found", message: "No product selected."});
      setPhase("error");
    }
  }, [loadStatus, productGid]);

  const missing = counts?.withoutBarcode ?? 0;
  const total = counts?.total ?? 0;

  const missingVariants = (variants ?? []).filter(
    (variant) => !variant.hasBarcode,
  );
  const selectedCount = missingVariants.filter(
    (variant) => selected[variant.gid],
  ).length;
  const allMissingSelected =
    missingVariants.length > 0 &&
    missingVariants.every((variant) => selected[variant.gid]);

  const setVariantSelected = (gid, checked) => {
    setSelected((previous) => {
      const next = {...previous};
      if (checked) {
        next[gid] = true;
      } else {
        delete next[gid];
      }
      return next;
    });
  };

  const selectAllMissing = () => {
    setSelected((previous) => {
      const next = {...previous};
      for (const variant of missingVariants) {
        next[variant.gid] = true;
      }
      return next;
    });
  };

  const clearSelection = () => setSelected({});

  const variantDetails = (variant) => {
    const parts = [];
    if (variant.sku) {
      parts.push(t("skuDetail", {sku: variant.sku}));
    }
    if (variant.hasBarcode) {
      parts.push(t("hasBarcodeDetail", {barcode: variant.barcode}));
    }
    return parts.length > 0 ? parts.join(" — ") : undefined;
  };

  const listVisible =
    (phase === "ready" || phase === "running" || phase === "success") &&
    variants !== null;
  const listEditable = phase === "ready";
  const selectionHeaderVisible =
    listVisible &&
    phase !== "success" &&
    variants.length > 1;

  const primaryButton = (() => {
    if (phase === "success" || (phase === "ready" && total > 0 && missing === 0)) {
      return {label: t("buttonDone"), disabled: false, loading: false, onClick: () => close()};
    }
    if (phase === "error") {
      return {label: t("buttonRetry"), disabled: false, loading: false, onClick: loadStatus};
    }
    if (phase === "ready" && total === 0) {
      return {label: t("buttonDone"), disabled: false, loading: false, onClick: () => close()};
    }
    return {
      label:
        selectedCount === 1
          ? t("buttonGenerateSelectedOne")
          : selectedCount > 1
            ? t("buttonGenerateSelected", {count: selectedCount})
            : t("buttonGenerate"),
      disabled: phase !== "ready" || selectedCount === 0,
      loading: phase === "running",
      onClick: generate,
    };
  })();

  return (
    <s-admin-action>
      <s-stack direction="block" gap="base">
        {phase === "loading" && (
          <s-box
            background="subdued"
            border="base"
            borderRadius="base"
            minBlockSize="72px"
            padding="base"
          >
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-spinner accessibilityLabel={t("loading")} />
              <s-text color="subdued">{t("loading")}</s-text>
            </s-stack>
          </s-box>
        )}

        {(phase === "ready" || phase === "running" || phase === "success") && product && (
          <s-stack direction="block" gap="small">
            <s-heading fontSize="base">{product.title || product.gid}</s-heading>
            {total > 0 && counts && (
              <s-stack direction="inline" gap="small-200">
                <s-badge tone={missing > 0 ? "warning" : "success"}>
                  {t("missingCount", {count: missing})}
                </s-badge>
                <s-badge tone={counts.withBarcode > 0 ? "success" : "neutral"}>
                  {t("hasBarcodeCount", {count: counts.withBarcode})}
                </s-badge>
              </s-stack>
            )}
            {total === 0 && (
              <s-text color="subdued">{t("hint_no_variants")}</s-text>
            )}
          </s-stack>
        )}

        {phase === "running" && (
          <s-box
            background="subdued"
            borderRadius="base"
            minBlockSize="56px"
            padding="small"
          >
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-spinner accessibilityLabel={t("running")} />
              <s-text color="subdued">{t("running")}</s-text>
            </s-stack>
          </s-box>
        )}

        {listVisible && (
          <s-box border="base" borderRadius="base" padding="none">
            <s-stack direction="block">
              {selectionHeaderVisible && (
                <s-box background="subdued" padding="small">
                  <s-stack
                    direction="inline"
                    justifyContent="space-between"
                    alignItems="center"
                    gap="small"
                  >
                    <s-checkbox
                      label={t("selectAllMissing")}
                      checked={allMissingSelected}
                      indeterminate={selectedCount > 0 && !allMissingSelected}
                      disabled={!listEditable || missingVariants.length === 0}
                      onChange={() =>
                        allMissingSelected ? clearSelection() : selectAllMissing()
                      }
                    />
                    <s-text color="subdued" fontSize="small">
                      {t("selectedCount", {
                        selected: selectedCount,
                        total: variants.length,
                      })}
                    </s-text>
                  </s-stack>
                </s-box>
              )}

              {variants.map((variant, index) => (
                <s-stack key={variant.gid} direction="block">
                  {(selectionHeaderVisible || index > 0) && <s-divider />}
                  <s-box
                    background={variant.hasBarcode ? "subdued" : "transparent"}
                    padding="small"
                  >
                    <s-stack
                      direction="inline"
                      justifyContent="space-between"
                      alignItems="center"
                      gap="small"
                    >
                      <s-checkbox
                        label={variant.title || t("untitledVariant")}
                        details={variantDetails(variant)}
                        checked={Boolean(selected[variant.gid])}
                        disabled={variant.hasBarcode || !listEditable}
                        onChange={(event) =>
                          setVariantSelected(variant.gid, event.currentTarget.checked)
                        }
                      />
                      <s-badge tone={variant.hasBarcode ? "success" : "warning"}>
                        {t(variant.hasBarcode ? "hasBarcodeBadge" : "missingBadge")}
                      </s-badge>
                    </s-stack>
                  </s-box>
                </s-stack>
              ))}
            </s-stack>
          </s-box>
        )}

        {phase === "success" && result && (
          <s-banner tone="success">
            {result.nothingToDo && (result.counts?.withoutBarcode ?? 0) === 0
              ? t("allSet", {total})
              : t("generationDone", {
                  generated: result.generated,
                  skipped: result.skipped,
                })}
          </s-banner>
        )}

        {phase === "error" && error && (
          <s-banner tone="critical">
            <s-stack direction="block">
              {error.message && <s-text>{error.message}</s-text>}
              <s-text>{t(HINT_KEYS[error.code] ?? "hint_default")}</s-text>
            </s-stack>
          </s-banner>
        )}
      </s-stack>

      <s-button
        slot="primary-action"
        variant="primary"
        disabled={primaryButton.disabled}
        loading={primaryButton.loading}
        onClick={primaryButton.onClick}
      >
        {primaryButton.label}
      </s-button>
      <s-button slot="secondary-actions" onClick={() => close()}>
        {t("buttonClose")}
      </s-button>
    </s-admin-action>
  );
}
