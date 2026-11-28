//! `cargo test --test dictation_probe -- --ignored --nocapture`: prints what macOS reports for
//! dictation on this machine (permissions, locale, on-device support). Asks for nothing.

#[cfg(target_os = "macos")]
#[test]
#[ignore = "reads this machine's speech settings"]
fn prints_dictation_support() {
    println!("{}", trama_lib::dictation::mac::probe());
}
