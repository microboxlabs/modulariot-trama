//! AES-256-GCM envelopes `v1:<base64 iv>:<base64 ciphertext+tag>`, the
//! server's format. The key is SHA-256 of the configured key string, and the
//! row context is authenticated data.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use sha2::{Digest, Sha256};

pub const VERSION: i64 = 1;
const PREFIX: &str = "v1";
const IV_BYTES: usize = 12;

pub struct Cipher(Aes256Gcm);

#[derive(Debug)]
pub struct CipherError(pub &'static str);

impl Cipher {
    pub fn new(key: &str) -> Self {
        let digest = Sha256::digest(key.as_bytes());
        let key = Key::<Aes256Gcm>::try_from(&digest[..]).expect("SHA-256 is 32 bytes");
        Self(Aes256Gcm::new(&key))
    }

    pub fn encrypt(&self, plaintext: &str, context: &str) -> String {
        let mut iv = [0u8; IV_BYTES];
        getrandom::fill(&mut iv).expect("system randomness");
        let nonce = Nonce::try_from(&iv[..]).expect("12-byte nonce");
        let sealed = self
            .0
            .encrypt(&nonce, Payload { msg: plaintext.as_bytes(), aad: context.as_bytes() })
            .expect("AES-GCM encrypts any short message");
        format!("{PREFIX}:{}:{}", STANDARD.encode(iv), STANDARD.encode(sealed))
    }

    pub fn decrypt(&self, envelope: &str, context: &str) -> Result<String, CipherError> {
        let unreadable = CipherError("Stored credential could not be decrypted");
        let parts: Vec<&str> = envelope.split(':').collect();
        let [PREFIX, iv, sealed] = parts.as_slice() else {
            return Err(CipherError("Stored credential is not in a form this build can read"));
        };
        let iv = STANDARD.decode(iv).map_err(|_| CipherError("Stored credential could not be decrypted"))?;
        let sealed = STANDARD.decode(sealed).map_err(|_| CipherError("Stored credential could not be decrypted"))?;
        let nonce = Nonce::try_from(iv.as_slice()).map_err(|_| CipherError("Stored credential could not be decrypted"))?;
        let plain = self.0.decrypt(&nonce, Payload { msg: &sealed, aad: context.as_bytes() }).map_err(|_| unreadable)?;
        String::from_utf8(plain).map_err(|_| CipherError("Stored credential could not be decrypted"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_only_with_the_same_key_and_context() {
        let a = Cipher::new(&"k".repeat(32));
        let sealed = a.encrypt("secret-value", "[\"t\",\"r\"]");
        assert!(sealed.starts_with("v1:"));
        assert!(!sealed.contains("secret-value"));
        assert_eq!(a.decrypt(&sealed, "[\"t\",\"r\"]").unwrap(), "secret-value");
        assert!(a.decrypt(&sealed, "[\"t\",\"other\"]").is_err());
        assert!(Cipher::new(&"j".repeat(32)).decrypt(&sealed, "[\"t\",\"r\"]").is_err());
        assert!(a.decrypt("v2:x:y", "[\"t\",\"r\"]").is_err());
    }
}
