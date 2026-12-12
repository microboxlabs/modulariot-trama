import type { Offer } from "./offers.ts";

export type SiteOffer = Offer & { currency: string };

/** `downloads` are server paths of the installers, such as `/downloads/Trama-latest.dmg`. */
export function structuredData(plans: SiteOffer[], downloads: string[]): string {
  const url = "https://trama.modulariot.com/";
  const publisher = { "@id": "https://modulariot.com/#organization" };
  const app = { "@id": `${url}#app` };
  const offers = plans.map((plan) => ({
    "@type": "Offer",
    name: `${plan.name} mensual`,
    priceSpecification: {
      "@type": "UnitPriceSpecification",
      price: plan.monthlyPrice,
      priceCurrency: plan.currency,
      unitCode: "MON",
    },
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
        operatingSystem: "macOS, Windows, Linux",
        downloadUrl: downloads.map((path) => `${url}${path.slice(1)}`),
        offers,
      },
    ],
  };
  const json = JSON.stringify(data).replaceAll("<", String.raw`\u003c`);
  return `<script type="application/ld+json">${json}</script>`;
}
