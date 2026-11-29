const ALPHABET: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
pub const ID_LEN: usize = 22;

/// 128 random bits in base62, always 22 characters.
pub fn random_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system randomness");
    let mut n = u128::from_be_bytes(bytes);
    let mut out = [b'0'; ID_LEN];
    for slot in out.iter_mut().rev() {
        *slot = ALPHABET[(n % 62) as usize];
        n /= 62;
    }
    String::from_utf8(out.to_vec()).expect("ASCII")
}

pub fn is_share_id(s: &str) -> bool {
    s.len() == ID_LEN && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_22_base62_characters_and_differ() {
        let a = random_id();
        assert!(is_share_id(&a), "{a}");
        assert_ne!(a, random_id());
        assert!(!is_share_id("short") && !is_share_id(&"a".repeat(21)) && !is_share_id(&format!("{}-", "a".repeat(21))));
        assert!(62f64.powi(22).log2() >= 128.0);
    }
}
