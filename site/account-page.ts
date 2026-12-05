import { startAccount } from "./account";
import { auth0, type OidcSettings } from "./auth";

declare const __PLATFORM_API__: string;
declare const __OIDC__: OidcSettings | null;

void startAccount(document, {
  api: __PLATFORM_API__,
  auth: __OIDC__ ? auth0(__OIDC__, location.origin) : null,
  fetch: (input, init) => fetch(input, init),
  url: location.href,
  go: (url) => location.assign(url),
  replace: (url) => history.replaceState(null, "", url),
  now: () => new Date(),
});
