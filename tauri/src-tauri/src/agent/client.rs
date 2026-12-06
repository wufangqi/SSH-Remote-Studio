//! Shared loopback IPC client for the local agent bridge (M0/M1).
//!
//! Both front ends (`srs` and `srs-mcp`) are thin clients for the in-app agent
//! server: resolve the endpoint descriptor, authenticate with its token, send
//! one line-delimited JSON request and read the events back. All panel
//! capability (connections, credentials, forwards, tasks) stays inside the app;
//! no client here touches keyring entries or `config.json`.
//!
//! One connection carries exactly one request: the server closes it when the
//! request's stream ends. `net.open` is the deliberate exception, because the
//! connection *is* the forward's lifetime, so its caller keeps the client open
//! (and reads until `closed`) instead of dropping it.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::path::Path;

use base64::Engine;
use serde_json::Value;

use crate::agent::protocol::{self, Envelope, Event, Request};
use crate::agent::{self, EndpointInfo};

/// A connected, authenticated peer. The server greets with `hello` before the
/// first request, and [`AgentClient::connect`] validates that greeting so a
/// version or transport mismatch fails here instead of misreading events.
pub struct AgentClient {
    reader: BufReader<TcpStream>,
    writer: TcpStream,
    endpoint: EndpointInfo,
    next_id: u64,
}

impl AgentClient {
    /// Connect to the endpoint the environment / [`agent::load_endpoint`] picks.
    pub fn connect() -> Result<Self, String> {
        Self::connect_endpoint(agent::load_endpoint()?)
    }

    /// Connect to a specific `agent/endpoint.json` descriptor (M1b-5b).
    ///
    /// The App must reach the bridge of *its own* data directory (including the
    /// `SRS_DATA_DIR` / startup-data overrides), not whichever endpoint the CLI
    /// discovery rules would find: `srs`/`srs-mcp` are launched with the
    /// environment, the App is not.
    pub fn connect_at(endpoint_path: &Path) -> Result<Self, String> {
        Self::connect_endpoint(agent::read_endpoint(endpoint_path)?)
    }

    fn connect_endpoint(endpoint: EndpointInfo) -> Result<Self, String> {
        let stream = TcpStream::connect(&endpoint.address).map_err(|error| {
            format!(
                "cannot reach the SSH Remote Studio agent at {} ({error}); start SSH Remote Studio or srsd, or set SRS_AGENT_ENDPOINT",
                endpoint.address
            )
        })?;
        let _ = stream.set_nodelay(true);
        let reader = BufReader::new(
            stream
                .try_clone()
                .map_err(|error| format!("could not open the agent connection: {error}"))?,
        );
        let mut client = Self {
            reader,
            writer: stream,
            endpoint,
            next_id: 1,
        };
        match client.read()?.event {
            Event::Hello {
                protocol,
                transport,
                ..
            } => {
                if protocol != protocol::PROTOCOL_VERSION {
                    return Err(format!(
                        "the app speaks agent protocol {protocol}, this client speaks {}; update both",
                        protocol::PROTOCOL_VERSION
                    ));
                }
                if transport != "tcp" {
                    return Err(format!("unsupported agent transport `{transport}`"));
                }
            }
            other => return Err(format!("unexpected agent greeting: {other:?}")),
        }
        Ok(client)
    }

    /// Send one request and return the id its events will carry.
    pub fn request(&mut self, method: &str, params: Value) -> Result<String, String> {
        let id = format!("srs-{}", self.next_id);
        self.next_id += 1;
        let request = Request {
            id: id.clone(),
            method: method.to_string(),
            params,
            token: self.endpoint.token.clone(),
        };
        let mut line = serde_json::to_vec(&request)
            .map_err(|error| format!("could not encode the request: {error}"))?;
        line.push(b'\n');
        self.writer
            .write_all(&line)
            .and_then(|_| self.writer.flush())
            .map_err(|error| format!("could not send the request: {error}"))?;
        Ok(id)
    }

    pub fn read(&mut self) -> Result<Envelope, String> {
        let mut line = String::new();
        let read = self
            .reader
            .read_line(&mut line)
            .map_err(|error| format!("the agent connection failed: {error}"))?;
        if read == 0 {
            return Err("the app closed the agent connection".into());
        }
        serde_json::from_str(line.trim_end())
            .map_err(|error| format!("the agent sent an unreadable message: {error}"))
    }

    /// Read until the event belongs to `id`. Events for other ids cannot
    /// appear on a single-request connection, so this only skips noise.
    ///
    /// The one exception is an `error` with an empty id: the server answers a
    /// request it could not even read (an over-long request line, invalid
    /// JSON) that way, and skipping it would turn a precise refusal into a
    /// wait for EOF ("the app closed the agent connection"). An empty id is
    /// otherwise only used by the greeting, which is not an error.
    pub fn read_for(&mut self, id: &str) -> Result<Envelope, String> {
        loop {
            let envelope = self.read()?;
            if envelope.id == id {
                return Ok(envelope);
            }
            if envelope.id.is_empty() {
                if let Event::Error { code, message } = &envelope.event {
                    return Err(format!("{message} ({code})"));
                }
            }
        }
    }
}

/// Decode one base64 stdout/stderr chunk from the bridge. Output is binary on
/// the wire so arbitrary remote bytes survive the JSON round trip unchanged.
pub fn decode_output(data: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|error| format!("the agent sent invalid base64 output: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::tests::{env_guard, EnvGuard};
    use std::io::Read as _;

    /// A request the bridge could not even read (over-long line, invalid JSON)
    /// is answered with an empty-id `error` and the connection closes. That
    /// error has to surface as the request's failure; skipping it would report
    /// "the app closed the agent connection" instead of the real reason.
    #[test]
    fn an_empty_id_error_is_reported_instead_of_the_eof() {
        let _env = env_guard();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener must bind");
        let address = listener.local_addr().expect("loopback address");
        let _endpoint = EnvGuard::set("SRS_AGENT_ENDPOINT", &address.to_string());
        let _token = EnvGuard::set("SRS_AGENT_TOKEN", "test-token");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("client must connect");
            stream
                .write_all(
                    b"{\"id\":\"\",\"event\":\"hello\",\"protocol\":1,\"app\":\"test\",\"transport\":\"tcp\"}\n",
                )
                .expect("hello must be written");
            let mut reader = std::io::BufReader::new(stream.try_clone().expect("clone"));
            let mut line = String::new();
            reader.read_line(&mut line).expect("request must arrive");
            // What `handle_connection` sends for a request line past its cap.
            stream
                .write_all(
                    b"{\"id\":\"\",\"event\":\"error\",\"code\":\"bad_request\",\"message\":\"Request line exceeds the 65536 byte limit\"}\n",
                )
                .expect("error must be written");
            // Then close, like the bridge does: the failure is terminal.
            let _ = stream.shutdown(std::net::Shutdown::Both);
            let mut sink = [0u8; 64];
            let _ = reader.read(&mut sink);
        });

        let mut client = AgentClient::connect().expect("the greeting must be accepted");
        let id = client
            .request(protocol::METHOD_SSH_EXEC, serde_json::json!({}))
            .expect("request must be written");
        let error = client
            .read_for(&id)
            .expect_err("the empty-id error must end the wait");
        assert!(
            error.contains("Request line exceeds"),
            "the bridge error must be reported, got: {error}"
        );
        drop(client);
        server.join().expect("server thread must end");
    }

    /// The App owns its own data directory, so it cannot rely on the CLI's
    /// environment-based discovery: `connect_at` must read exactly the
    /// descriptor it is given, including its sibling token file.
    #[test]
    fn connect_at_reads_the_given_descriptor_and_its_token() {
        let _env = env_guard();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("listener must bind");
        let address = listener.local_addr().expect("loopback address");

        let dir = std::env::temp_dir().join(format!(
            "srs-client-at-{}-{}",
            std::process::id(),
            crate::agent::tasks::now_millis()
        ));
        let agent_dir = dir.join(crate::agent::AGENT_DIR);
        std::fs::create_dir_all(&agent_dir).expect("agent dir must be created");
        std::fs::write(agent_dir.join("token"), "file-token\n").expect("token file");
        let endpoint_path = agent_dir.join(crate::agent::ENDPOINT_FILE);
        std::fs::write(
            &endpoint_path,
            serde_json::to_vec(&serde_json::json!({
                "transport": "tcp",
                "address": address.to_string(),
                "protocol": protocol::PROTOCOL_VERSION,
                "tokenFile": "token"
            }))
            .expect("endpoint must encode"),
        )
        .expect("endpoint must be written");

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("client must connect");
            stream
                .write_all(
                    b"{\"id\":\"\",\"event\":\"hello\",\"protocol\":1,\"app\":\"test\",\"transport\":\"tcp\"}\n",
                )
                .expect("hello must be written");
            let mut reader = std::io::BufReader::new(stream.try_clone().expect("clone"));
            let mut line = String::new();
            let read = reader.read_line(&mut line).expect("read must succeed");
            let mut sink = [0u8; 64];
            let _ = reader.read(&mut sink);
            (read, line)
        });

        let client =
            AgentClient::connect_at(&endpoint_path).expect("the greeting must be accepted");
        // The token is the descriptor's sibling file, not an environment
        // override (the test environment is not allowed to set one).
        if std::env::var_os("SRS_AGENT_TOKEN").is_none() {
            assert_eq!(client.endpoint.token, "file-token");
        }
        drop(client);

        let (read, line) = server.join().expect("server thread must end");
        assert_eq!(read, 0, "connect must not send a request: {line}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
