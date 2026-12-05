import { loadMercadoPago, startCheckout } from "./checkout";

declare const __PLATFORM_API__: string;

void startCheckout(document, location.hash, {
  api: __PLATFORM_API__,
  fetch: (input, init) => fetch(input, init),
  loadSdk: () => loadMercadoPago(document),
  now: () => new Date(),
});
