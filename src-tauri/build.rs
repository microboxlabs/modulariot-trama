fn main() {
    for name in ["MIOT_OIDC_ISSUER", "MIOT_OIDC_CLIENT_ID", "MIOT_API_URL"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    tauri_build::build()
}
