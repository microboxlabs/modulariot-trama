//! A reader of `text/event-stream` bodies: the `event` and `data` fields; comments and other
//! fields are skipped. Lines end with LF or CRLF.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    /// `message` when the server sent no `event` field.
    pub name: String,
    pub data: String,
}

#[derive(Debug, Default)]
pub struct Parser {
    pending: Vec<u8>,
    name: String,
    data: String,
}

impl Parser {
    /// The events that `bytes` complete, in order.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Event> {
        self.pending.extend_from_slice(bytes);
        let mut events = Vec::new();
        let mut start = 0;
        while let Some(end) = self.pending[start..].iter().position(|b| *b == b'\n').map(|i| start + i) {
            let raw = &self.pending[start..end];
            let line = String::from_utf8_lossy(raw.strip_suffix(b"\r").unwrap_or(raw)).into_owned();
            start = end + 1;
            events.extend(self.line(&line));
        }
        self.pending.drain(..start);
        events
    }

    fn line(&mut self, line: &str) -> Option<Event> {
        if line.is_empty() {
            let name = std::mem::take(&mut self.name);
            let mut data = std::mem::take(&mut self.data);
            // Drops the last newline; an event without `data` lines is not dispatched.
            data.pop()?;
            return Some(Event { name: if name.is_empty() { "message".into() } else { name }, data });
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = line.split_once(':').map_or((line, ""), |(f, v)| (f, v.strip_prefix(' ').unwrap_or(v)));
        match field {
            "event" => self.name = value.into(),
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
            }
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(name: &str, data: &str) -> Event {
        Event { name: name.into(), data: data.into() }
    }

    const STREAM: &str = ": keep-alive\n\nevent: ready\ndata: {\"name\":\"Bodega ñandú\"}\n\nevent: run\r\ndata: a\r\ndata:b\r\ndata:  c\r\nid: 7\r\n\r\nevent: sin-datos\n\ndata: sin nombre\n\ndata\n\nevent: revoked\ndata: {}\n";

    #[test]
    fn events_come_out_whole_wherever_the_bytes_split() {
        let bytes = STREAM.as_bytes();
        let whole = Parser::default().feed(bytes);
        assert_eq!(whole, [event("ready", "{\"name\":\"Bodega ñandú\"}"), event("run", "a\nb\n c"), event("message", "sin nombre"), event("message", "")]);
        for split in 0..=bytes.len() {
            let mut p = Parser::default();
            let mut got = p.feed(&bytes[..split]);
            got.extend(p.feed(&bytes[split..]));
            assert_eq!(got, whole, "split at byte {split}");
        }
        let mut p = Parser::default();
        let one_by_one: Vec<Event> = bytes.iter().flat_map(|b| p.feed(std::slice::from_ref(b))).collect();
        assert_eq!(one_by_one, whole);
        assert_eq!(p.feed(b"\n"), [event("revoked", "{}")], "an event ends at its blank line");
    }
}
