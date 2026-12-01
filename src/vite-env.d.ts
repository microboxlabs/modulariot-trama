interface ImportMetaEnv {
  readonly MIOT_BASE_URL: string;
  readonly MIOT_API_URL?: string;
  readonly MIOT_LOGIN_URL: string;
  readonly MIOT_OAUTH_TOKEN_URL: string;
  readonly MIOT_OIDC_ISSUER?: string;
  readonly MIOT_OIDC_CLIENT_ID?: string;
  readonly MIOT_OIDC_CONNECTIONS?: string;
  readonly MIOT_OIDC_DB_CONNECTION?: string;
  readonly MIOT_OIDC_PASSWORDLESS?: string;
  readonly VITE_MAPBOX_TOKEN?: string;
  readonly TRAMA_PUBLIC_SHARING_URL?: string;
}

declare const __APP_VERSION__: string;
