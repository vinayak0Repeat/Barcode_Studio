import "@shopify/ui-extensions/preact";
import {render} from "preact";
import {useEffect, useState} from "preact/hooks";

export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const {i18n, close, data} = shopify;
  const productGid = data?.selected?.[0]?.id;
  const [printLabelsUrl, setPrintLabelsUrl] = useState(null);
  const [linkState, setLinkState] = useState(productGid ? "loading" : "noProduct");

  useEffect(() => {
    if (!productGid) {
      setLinkState("noProduct");
      return;
    }

    let cancelled = false;
    setPrintLabelsUrl(null);
    setLinkState("loading");
    void (async () => {
      try {
        const response = await fetch("/api/product-barcode-action", {
          method: "POST",
          headers: {"content-type": "application/json"},
          body: JSON.stringify({operation: "printUrl", productGid}),
        });
        const result = await response.json();
        if (!response.ok || !result?.ok || typeof result.url !== "string") {
          throw new Error("Could not prepare the Print Labels link.");
        }
        if (cancelled) return;
        setPrintLabelsUrl(result.url);
        setLinkState("ready");
      } catch {
        if (cancelled) return;
        setLinkState("unavailable");
      }
    })();

    return () => { cancelled = true; };
  }, [productGid]);

  return (
    <s-admin-action>
      <s-stack direction="block" gap="base">
        <s-text>{i18n.translate("intro")}</s-text>
        {!printLabelsUrl && (
          <s-banner tone="critical">
            {i18n.translate(
              linkState === "loading"
                ? "loadingLink"
                : linkState === "noProduct"
                  ? "productUnavailable"
                  : "linkUnavailable",
            )}
          </s-banner>
        )}
        <s-text>{i18n.translate("appFallback")}</s-text>
        {printLabelsUrl && (
          <s-link href={printLabelsUrl} target="_blank">
            {i18n.translate("openPrintLabels")}
          </s-link>
        )}
      </s-stack>
      <s-button slot="secondary-actions" onClick={() => close()}>
        {i18n.translate("close")}
      </s-button>
    </s-admin-action>
  );
}
