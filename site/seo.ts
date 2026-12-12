import type { Offer } from "./offers.ts";

export type SiteOffer = Offer & { currency: string };

export function structuredData(plans: SiteOffer[]): string {
  const url = "https://trama.modulariot.com/";
  const publisher = { "@id": "https://modulariot.com/#organization" };
  const app = { "@id": `${url}#app` };
  const offers = plans.map((plan) => ({
    "@type": "Offer",
    name: `${plan.name} mensual`,
    price: plan.monthlyPrice,
    priceCurrency: plan.currency,
    eligibleRegion: "CL",
    url: `${url}#pricing`,
  }));
  const data = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", ...publisher, name: "ModularIoT", url: "https://modulariot.com/" },
      { "@type": "WebSite", name: "Trama", url, inLanguage: "es-CL", publisher, about: app },
      {
        "@type": "SoftwareApplication",
        ...app,
        name: "Trama",
        url,
        publisher,
        applicationCategory: "BusinessApplication",
        operatingSystem: "macOS",
        downloadUrl: `${url}download.html`,
        offers,
      },
    ],
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replaceAll("<", "\\u003c")}</script>`;
}
