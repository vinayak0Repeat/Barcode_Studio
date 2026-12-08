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
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const loadStatus = useCallback(async () => {
    setPhase("loading");
    setError(null);
    try {
      const body = await callApi({operation: "status", productGid});
      setProduct(body.product);
      setCounts(body.counts);
      setPhase("ready");
    } catch (err) {
      setError(err);
      setPhase("error");
    }
  }, [productGid]);

  const generate = useCallback(async () => {
    setPhase("running");
    setError(null);
    try {
      const body = await callApi({operation: "generate", productGid});
      setResult(body);
      if (body.counts) {
        setCounts(body.counts);
      }
      setPhase("success");
    } catch (err) {
      setError(err);
      setPhase("error");
    }
  }, [productGid]);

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
      label: t("buttonGenerate"),
      disabled: phase !== "ready" || missing === 0,
      loading: phase === "running",
      onClick: generate,
    };
  })();

  return (
    <s-admin-action>
      <s-stack direction="block">
        {(phase === "loading" || phase === "running") && (
          <s-stack direction="inline">
            <s-spinner accessibilityLabel={phase === "loading" ? t("loading") : t("running")} />
            <s-text>{phase === "loading" ? t("loading") : t("running")}</s-text>
          </s-stack>
        )}

        {(phase === "ready" || phase === "success") && product && (
          <s-text type="strong">{product.title || product.gid}</s-text>
        )}

        {(phase === "ready" || phase === "running" || phase === "success") && counts && (
          <s-text>
            {total === 0
              ? t("hint_no_variants")
              : missing > 0
                ? t("counts", {missing, total, ready: counts.withBarcode})
                : t("allSet", {total})}
          </s-text>
        )}

        {phase === "success" && result && (
          <s-banner tone="success">
            {result.nothingToDo
              ? t("allSet", {total})
              : t("generationDone", {generated: result.generated, skipped: result.skipped})}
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
