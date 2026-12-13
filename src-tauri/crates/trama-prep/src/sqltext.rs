//! Text helpers for SQL handed to the engine: quoting, a check that a text holds
//! one statement, and the identifiers a text names. Strings, quoted identifiers,
//! dollar-quoted strings and comments are skipped.

use crate::error::{Error, Result};

pub fn ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub fn string(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

pub fn path(p: &std::path::Path) -> String {
    string(&p.to_string_lossy())
}

enum Token<'a> {
    Word(&'a str),
    Quoted(String),
    Semicolon,
    Other,
}

fn tokens(text: &str) -> Vec<(usize, Token<'_>)> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        let start = i;
        match c {
            _ if c.is_ascii_whitespace() => i += 1,
            b'-' if b.get(i + 1) == Some(&b'-') => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if b.get(i + 1) == Some(&b'*') => {
                i += 2;
                while i < b.len() && !(b[i] == b'*' && b.get(i + 1) == Some(&b'/')) {
                    i += 1;
                }
                i = (i + 2).min(b.len());
            }
            b'\'' => {
                let backslash = start > 0 && matches!(b[start - 1], b'e' | b'E') && (start < 2 || !is_word(b[start - 2]));
                i += 1;
                while i < b.len() {
                    if backslash && b[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if b[i] == b'\'' {
                        if b.get(i + 1) == Some(&b'\'') {
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
                i = (i + 1).min(b.len());
                out.push((start, Token::Other));
            }
            b'"' => {
                i += 1;
                let mut name = String::new();
                while i < b.len() {
                    if b[i] == b'"' {
                        if b.get(i + 1) == Some(&b'"') {
                            name.push('"');
                            i += 2;
                            continue;
                        }
                        break;
                    }
                    let ch = text[i..].chars().next().unwrap_or('\0');
                    name.push(ch);
                    i += ch.len_utf8().max(1);
                }
                i = (i + 1).min(b.len());
                out.push((start, Token::Quoted(name)));
            }
            b'$' => {
                let tag_end = text[i + 1..].find('$').map(|p| i + 1 + p);
                let tag = tag_end.map(|e| &text[i..=e]).filter(|t| t[1..t.len() - 1].bytes().all(is_word));
                match tag {
                    Some(tag) => {
                        let body = i + tag.len();
                        i = text[body..].find(tag).map_or(b.len(), |p| body + p + tag.len());
                        out.push((start, Token::Other));
                    }
                    None => {
                        i += 1;
                        out.push((start, Token::Other));
                    }
                }
            }
            b';' => {
                i += 1;
                out.push((start, Token::Semicolon));
            }
            _ if is_word(c) || c >= 0x80 => {
                while i < b.len() && (is_word(b[i]) || b[i] >= 0x80) {
                    i += 1;
                }
                out.push((start, Token::Word(&text[start..i])));
            }
            _ => {
                i += 1;
                out.push((start, Token::Other));
            }
        }
    }
    out
}

fn is_word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// The text without trailing semicolons, or `not_one_select` when a semicolon
/// separates two statements. `what` names the text in the message.
pub fn one_statement<'a>(text: &'a str, what: &str) -> Result<&'a str> {
    let toks = tokens(text);
    let mut end = text.len();
    let mut seen_semicolon = false;
    for (pos, tok) in &toks {
        match tok {
            Token::Semicolon => {
                if !seen_semicolon {
                    end = *pos;
                }
                seen_semicolon = true;
            }
            _ if seen_semicolon => {
                return Err(Error::new("not_one_select", format!("{what} holds more than one statement; write a single SELECT")));
            }
            _ => {}
        }
    }
    let body = text[..end].trim();
    if body.is_empty() || !toks.iter().any(|(_, t)| matches!(t, Token::Word(_) | Token::Quoted(_))) {
        return Err(Error::new("syntax", format!("{what} is empty")));
    }
    Ok(body)
}

/// Identifiers the text names: unquoted ones in lower case, quoted ones as written.
pub fn identifiers(text: &str) -> Vec<String> {
    tokens(text)
        .into_iter()
        .filter_map(|(_, t)| match t {
            Token::Word(w) if !w.as_bytes()[0].is_ascii_digit() => Some(w.to_lowercase()),
            Token::Quoted(q) => Some(q),
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_statement_strips_trailing_semicolons_and_refuses_a_second_statement() {
        assert_eq!(one_statement("select 1;  -- done\n", "x").unwrap(), "select 1");
        assert_eq!(one_statement("select ';' as a, \"b;\" from t", "x").unwrap(), "select ';' as a, \"b;\" from t");
        assert_eq!(one_statement("select $$a;b$$, E'\\';' -- ;\n/* ; */", "x").unwrap(), "select $$a;b$$, E'\\';' -- ;\n/* ; */");
        assert_eq!(one_statement("select 1; drop table t", "x").unwrap_err().code, "not_one_select");
        assert_eq!(one_statement(" ; ", "x").unwrap_err().code, "syntax");
    }

    #[test]
    fn identifiers_skip_strings_and_comments() {
        let ids = identifiers("select a from Viajes v join \"Other\" o on 1=1 where x = 'flota' -- camiones\n");
        assert!(ids.contains(&"viajes".to_string()) && ids.contains(&"Other".to_string()));
        assert!(!ids.contains(&"flota".to_string()) && !ids.contains(&"camiones".to_string()));
    }

    #[test]
    fn quoting_doubles_the_quote_character() {
        assert_eq!(ident("a\"b"), "\"a\"\"b\"");
        assert_eq!(string("it's"), "'it''s'");
    }
}
