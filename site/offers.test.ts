import { describe, expect, it } from "vitest";
import { annualSaving, clp, enterprisePanel, featuresOf, limitText, planCards, type Offer } from "./offers";
import catalog from "./offers.json";

const offers = catalog as Offer[];
const byCode = (code: string) => offers.find((o) => o.code === code)!;

describe("site offers", () => {
  it("formats prices in Chilean pesos", () => {
    expect(clp(19990)).toBe("$19.990");
    expect(clp(599900)).toBe("$599.900");
  });

  it("words limits like the app", () => {
    expect(limitText("sharedBoards", 3)).toBe("hasta 3");
    expect(limitText("invitedReaders", null)).toBe("Sin límite");
    expect(limitText("minRefreshSeconds", 60)).toBe("cada 60 s");
    expect(limitText("members", 5)).toBe("5");
  });

  it("lists only the features an offer has", () => {
    expect(featuresOf(byCode("STARTER"))).toEqual([]);
    expect(featuresOf(byCode("PRO"))).toEqual(["Conexión a ModularIoT", "Soporte por correo"]);
  });

  it("computes the annual saving", () => {
    expect(annualSaving(byCode("PRO"))).toBe(19990 * 12 - 199900);
    expect(annualSaving(byCode("ENTERPRISE"))).toBe(0);
  });

  it("renders one card per offer sold online and marks the recommended one", () => {
    const html = planCards(offers);
    expect(html.match(/<article class="plan"/g)).toHaveLength(3);
    expect(html).toContain("<b>$9.990</b> /mes");
    expect(html).toContain("<b>$199.900</b> /año");
    expect(html.match(/data-recommended/g)).toHaveLength(1);
    expect(html).not.toContain("Enterprise");
  });

  it("links each card to the account page with the offer chosen", () => {
    const html = planCards(offers);
    expect(html).toContain('href="/account.html?offer=PRO&amp;period=MONTHLY" data-plan-link="PRO">Contratar Pro</a>');
    expect(html.match(/data-plan-link=/g)).toHaveLength(3);
  });

  it("renders the offer sold by contact apart", () => {
    const html = enterprisePanel(offers);
    expect(html).toContain("<h3>Enterprise</h3>");
    expect(html).toContain("Inicio de sesión SAML");
    expect(html).toContain("Miembros sin límite");
    expect(enterprisePanel(offers.filter((o) => o.purchasable))).toBe("");
  });

  it("escapes names from the catalog", () => {
    expect(planCards([{ ...byCode("PRO"), name: "<b>Pro</b>" }])).toContain("&lt;b&gt;Pro&lt;/b&gt;");
  });
});
