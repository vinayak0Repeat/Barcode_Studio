import "@shopify/ui-extensions/preact";
import {render} from "preact";

export default async () => {
  render(<Extension />, document.body);
};

function Extension() {
  const {i18n, close, data} = shopify;
  const productGid = data?.selected?.[0]?.id;
  const printLabelsUrl = productGid
    ? `/app/print-labels?productGid=${encodeURIComponent(productGid)}`
    : null;

  return (
    <s-admin-action>
      <s-stack direction="block" gap="base">
        <s-text>{i18n.translate("intro")}</s-text>
        {!printLabelsUrl && (
          <s-banner tone="critical">
            {i18n.translate("productUnavailable")}
          </s-banner>
        )}
      </s-stack>
      {printLabelsUrl ? (
        <s-link slot="primary-action" href={printLabelsUrl}>
          {i18n.translate("openPrintLabels")}
        </s-link>
      ) : (
        <s-button slot="primary-action" disabled>
          {i18n.translate("openPrintLabels")}
        </s-button>
      )}
      <s-button slot="secondary-actions" onClick={() => close()}>
        {i18n.translate("close")}
      </s-button>
    </s-admin-action>
  );
}
