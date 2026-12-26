//! OpAMP messages. On the WebSocket each binary frame is the header byte 0 followed by one
//! protobuf message; over plain HTTP the body is the message alone.

#[allow(clippy::all, clippy::pedantic)]
pub mod proto;

use prost::Message;
use proto::any_value::Value;
use proto::{AgentDescription, AnyValue, KeyValue};

pub const PATH: &str = "/api/v1/trama/opamp";

/// The content type of OpAMP over plain HTTP.
pub const CONTENT_TYPE: &str = "application/x-protobuf";

/// ReportsStatus, AcceptsRemoteConfig, ReportsEffectiveConfig, AcceptsRestartCommand,
/// ReportsHealth and ReportsRemoteConfig.
pub const CAPABILITIES: u64 = 0x1C07;

pub fn encode<M: Message>(message: &M) -> Vec<u8> {
    let mut frame = Vec::with_capacity(message.encoded_len() + 1);
    frame.push(0);
    frame.extend(message.encode_to_vec());
    frame
}

pub fn decode<M: Message + Default>(frame: &[u8]) -> Result<M, String> {
    let mut rest = frame;
    let header = prost::encoding::decode_varint(&mut rest).map_err(|_| "El mensaje no trae cabecera".to_string())?;
    if header != 0 {
        return Err(format!("El mensaje trae la cabecera {header}; se espera 0"));
    }
    M::decode(rest).map_err(|e| format!("El mensaje no se entiende: {e}"))
}

/// `os.type` as OpenTelemetry names it.
pub fn os() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    }
}

/// `host.arch` as OpenTelemetry names it.
pub fn arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "x86" => "x86",
        other => other,
    }
}

fn text(key: &str, value: &str) -> KeyValue {
    KeyValue { key: key.into(), value: Some(AnyValue { value: Some(Value::StringValue(value.into())) }) }
}

pub fn description(version: &str, instance: &str) -> AgentDescription {
    AgentDescription {
        identifying_attributes: vec![text("service.name", "trama-island"), text("service.version", version), text("service.instance.id", instance)],
        non_identifying_attributes: vec![text("os.type", os()), text("host.arch", arch())],
    }
}

#[cfg(test)]
mod tests {
    use super::proto::{AgentCapabilities as A, AgentToServer, RemoteConfigStatus, RemoteConfigStatuses, ServerToAgent, ServerToAgentFlags};
    use super::*;

    #[test]
    fn the_capabilities_are_the_six_bits_of_the_island() {
        let bits = [A::ReportsStatus, A::AcceptsRemoteConfig, A::ReportsEffectiveConfig, A::AcceptsRestartCommand, A::ReportsHealth, A::ReportsRemoteConfig];
        assert_eq!(bits.iter().fold(0u64, |all, b| all | *b as u64), CAPABILITIES);
    }

    #[test]
    fn a_frame_is_the_zero_header_and_the_message() {
        let message = AgentToServer {
            instance_uid: vec![7; 16],
            sequence_num: 3,
            capabilities: CAPABILITIES,
            remote_config_status: Some(RemoteConfigStatus { last_remote_config_hash: vec![1, 2], status: RemoteConfigStatuses::Applied as i32, error_message: String::new() }),
            ..Default::default()
        };
        let frame = encode(&message);
        assert_eq!(frame[0], 0);
        assert_eq!(&frame[1..], message.encode_to_vec().as_slice());
        assert_eq!(decode::<AgentToServer>(&frame).unwrap(), message);

        let reply = ServerToAgent { instance_uid: vec![7; 16], flags: ServerToAgentFlags::ReportFullState as u64, capabilities: 7, ..Default::default() };
        assert_eq!(decode::<ServerToAgent>(&encode(&reply)).unwrap(), reply);
        let mut long_zero = vec![0x80, 0x00];
        long_zero.extend(reply.encode_to_vec());
        assert_eq!(decode::<ServerToAgent>(&long_zero).unwrap(), reply, "the header is a varint");
    }

    #[test]
    fn a_frame_without_the_zero_header_is_refused() {
        let body = ServerToAgent::default().encode_to_vec();
        let mut one = vec![1];
        one.extend(&body);
        assert!(decode::<ServerToAgent>(&one).unwrap_err().contains("cabecera 1"));
        assert!(decode::<ServerToAgent>(&[]).is_err());
        assert!(decode::<ServerToAgent>(&[0, 0xff, 0xff]).is_err());
    }

    #[test]
    fn the_description_names_the_service_and_the_host() {
        let d = description("0.1.0", "0190c0de-0000-7000-8000-000000000001");
        let keys: Vec<&str> = d.identifying_attributes.iter().map(|k| k.key.as_str()).collect();
        assert_eq!(keys, ["service.name", "service.version", "service.instance.id"]);
        let values: Vec<Option<Value>> = d.identifying_attributes.iter().map(|k| k.value.clone().and_then(|v| v.value)).collect();
        assert_eq!(values[0], Some(Value::StringValue("trama-island".into())));
        assert_eq!(d.non_identifying_attributes.iter().map(|k| k.key.as_str()).collect::<Vec<_>>(), ["os.type", "host.arch"]);
    }
}
