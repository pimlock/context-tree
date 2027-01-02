use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::browser::{Browser, capitalized};
use crate::host::{Stopped, browser_in_messages, last_stop, running_browser};
use crate::paths::{check_private_directory, clients_dir, private_directory, root_dir, socket_dir, socket_path, uid};
use crate::peercred::peer_uid;
use crate::program::program;
use crate::protocol::{
    Error, LineError, PROTOCOL, Result, hex, is_token, parse_object, random_hex, read_line, request_timeout,
};
use crate::setup::connect_steps;

/// What a paired client's status says when the browser may not share tabs with tools. Older extensions and
/// browsers without that permission leave `dataAllowed` out.
pub fn data_problem(status: &Value) -> Option<String> {
    (status["dataAllowed"] == false).then(|| {
        let browser = browser_in_messages();
        format!(
            "{} does not allow Context Tree to share tabs with tools, so every request for tabs is refused. \
             In {browser}, open Context Tree Settings → Tools and agents and choose “Allow in Firefox”.",
            capitalized(&browser)
        )
    })
}

/// What to add to `doctor` for the browsers that need it, when a message cannot name the flag itself.
const OTHER_BROWSERS: &str = "For Google Chrome or Chromium, add `--browser chrome` or `--browser chromium`.";

/// `program`'s `doctor` for the browser whose host runs, and what to say after it when that browser is not one `doctor`
/// knows. `doctor` checks one browser's registration, and Firefox's without `--browser`. While no host runs, no command
/// knows the browser, and the last host's status file is no basis for a guess: it names the browser of the last host
/// that connected, no browser once a host has stopped at the handshake, and never a browser that has not connected
/// yet, such as one that `setup` was just run for.
pub fn doctor_command(program: &str, running: Option<&str>) -> (String, Option<&'static str>) {
    match running.and_then(Browser::named) {
        Some(browser) => (format!("{program} doctor{}", browser.flag()), None),
        None => (format!("{program} doctor"), Some(OTHER_BROWSERS)),
    }
}

/// Where every message about a host that cannot be reached sends the user next.
fn doctor_hint() -> String {
    let (command, note) = doctor_command(&program(), running_browser().as_deref());
    let note = note.map_or_else(String::new, |note| format!(" {note}"));
    format!("If it still fails, run `{command}`.{note}")
}

/// The end of every message about a host that cannot be reached, unless it stopped with a reason of its own.
pub fn connect_hint() -> String {
    format!(
        "Start {} with Context Tree; it connects by itself once tools are turned on in its Settings. {}",
        browser_in_messages(),
        doctor_hint()
    )
}

/// An error reply from Firefox or the host, as the schema's `Error` definition describes it.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub code: String,
    pub message: String,
    pub value: Value,
}

impl ApiError {
    pub fn into_error(self) -> Error {
        match self.code.as_str() {
            "unauthorized" | "forbidden" => Error::NotAuthorized(self.message),
            "unavailable" => Error::Unavailable(self.message),
            _ => Error::Failure(self.message),
        }
    }
}

pub type Reply = std::result::Result<Value, ApiError>;

/// Whether an extension refused a batch because it doesn't know `create`: then no kind of operation fits that one. An
/// extension that knows it says what is wrong inside the operation instead.
fn lacks_create(error: &Value, operations: &Value) -> bool {
    let failures = error["details"]["errors"].as_array().map_or(&[][..], Vec::as_slice);
    error["code"] == "invalid_params"
        && operations.as_array().is_some_and(|operations| {
            operations.iter().enumerate().any(|(index, operation)| {
                let path = format!("/operations/{index}");
                operation["type"] == "create"
                    && failures
                        .iter()
                        .any(|failure| failure["path"] == path.as_str() && failure["keyword"] == "oneOf")
            })
        })
}

/// Sends one request and reads reply lines until the final one, passing progress lines to `progress`.
pub fn call_with_progress(
    method: &str,
    params: Value,
    auth: Option<&str>,
    progress: &mut dyn FnMut(&Value),
) -> Result<Reply> {
    let wait_ms = params.get("waitMs").and_then(Value::as_u64);
    let mut request = json!({"v": PROTOCOL, "id": random_hex(8), "method": method, "params": params});
    if let Some(auth) = auth {
        request["auth"] = auth.into();
    }
    let mut encoded = serde_json::to_vec(&request).map_err(|error| error.to_string())?;
    encoded.push(b'\n');
    let stream = connect()?;
    let limit = Some(request_timeout(wait_ms) + Duration::from_secs(5));
    stream.set_read_timeout(limit)?;
    stream.set_write_timeout(limit)?;
    (&stream).write_all(&encoded).map_err(|_| {
        Error::Unavailable(format!(
            "The Context Tree host closed the connection. {}",
            connect_hint()
        ))
    })?;
    let mut reader = BufReader::new(&stream);
    loop {
        let line = read_line(&mut reader).map_err(|error| match error {
            LineError::Io(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => {
                Error::Unavailable(format!(
                    "Timed out waiting for the Context Tree host. Check that {} is responsive.",
                    browser_in_messages()
                ))
            }
            LineError::Closed => Error::Unavailable(format!("{} {}", error.message(), connect_hint())),
            _ => Error::Failure(error.message()),
        })?;
        let Some(mut reply) = parse_object(&line) else {
            return Err("Unexpected reply from the Context Tree host.".into());
        };
        if let Some(update) = reply.get("progress") {
            progress(update);
            continue;
        }
        return match reply.get("ok").and_then(Value::as_bool) {
            Some(true) => Ok(Ok(reply.remove("result").unwrap_or_else(|| json!({})))),
            Some(false) => {
                let value = reply.remove("error").unwrap_or_else(|| json!({}));
                let field = |key| value.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
                let mut message = field("message");
                if message.is_empty() {
                    message = format!("{} rejected the request.", capitalized(&browser_in_messages()));
                }
                if method == "action.submit" && lacks_create(&value, &request["params"]["operations"]) {
                    message = format!(
                        "The Context Tree extension in {} is too old to create contexts for tools, so nothing changed. \
                         Update it, or ask the user to create the context.",
                        browser_in_messages()
                    );
                }
                Ok(Err(ApiError {
                    code: field("code"),
                    message,
                    value,
                }))
            }
            None => Err("Unexpected reply from the Context Tree host.".into()),
        };
    }
}

pub fn call(method: &str, params: Value, auth: Option<&str>) -> Result<Reply> {
    call_with_progress(method, params, auth, &mut |_| {})
}

/// Calls a method and turns an error reply into an `Error` with the matching exit status.
pub fn call_ok(method: &str, params: Value, auth: Option<&str>) -> Result<Value> {
    call(method, params, auth)?.map_err(ApiError::into_error)
}

/// Why the socket is missing: the host's own last words if it stopped, else the generic hint. Each ends with what to
/// do now. A host's reason ends with "then reconnect" and names no control, and the extension that got it does not try
/// again by itself.
pub fn unavailable_message() -> String {
    let path = socket_path();
    let doctor = doctor_hint();
    match last_stop() {
        Some(Stopped { message, other: None }) => format!(
            "Context Tree is not connected at {}. The host stopped: {message} To reconnect, {}. {doctor}",
            path.display(),
            connect_steps()
        ),
        // Another version's reason may be about what has changed since, such as a host that was too old. `doctor`
        // shows it while the browser may still start that version.
        Some(Stopped { other: Some(other), .. }) => format!(
            "Context Tree is not connected (no socket at {}). The last host to start was {other}, not this one ({}), \
             so why it stopped says nothing about this one. Start {} with Context Tree. If it runs, {}. {doctor}",
            path.display(),
            crate::VERSION,
            browser_in_messages(),
            connect_steps()
        ),
        None => format!(
            "Context Tree is not connected (no socket at {}). {}",
            path.display(),
            connect_hint()
        ),
    }
}

fn connect() -> Result<UnixStream> {
    let path = socket_path();
    // Check the directory and socket before sending a token to whatever listens there.
    match check_private_directory(&socket_dir()) {
        Ok(()) => {}
        Err(_) if !socket_dir().exists() => return Err(Error::Unavailable(unavailable_message())),
        Err(error) => return Err(error),
    }
    match fs::symlink_metadata(&path) {
        Ok(info) if info.file_type().is_socket() && info.uid() == uid() => {}
        Ok(_) => return Err(format!("{} is not a socket owned by this user.", path.display()).into()),
        Err(_) => return Err(Error::Unavailable(unavailable_message())),
    }
    // A host that is restarting refuses connections for a moment; retry briefly.
    let deadline = Instant::now() + Duration::from_secs(1);
    let stream = loop {
        match UnixStream::connect(&path) {
            Ok(stream) => break stream,
            Err(error) if error.kind() == io::ErrorKind::ConnectionRefused && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(100));
            }
            Err(error) if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused) => {
                return Err(Error::Unavailable(unavailable_message()));
            }
            Err(error) => return Err(error.into()),
        }
    };
    if peer_uid(&stream) != Some(uid()) {
        return Err("The Context Tree socket belongs to another user.".into());
    }
    Ok(stream)
}

pub fn digest_of(token: &str) -> String {
    hex(&Sha256::digest(token.as_bytes()))
}

pub fn is_client_name(name: &str) -> bool {
    (1..=40).contains(&name.len())
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub fn token_path(client: &str) -> PathBuf {
    clients_dir().join(format!("{client}.token"))
}

/// A new token that waits for approval while the paired one in `token_path` keeps working.
pub fn pending_token_path(client: &str) -> PathBuf {
    clients_dir().join(format!("{client}.pending"))
}

/// The pairing name Firefox shows on its cards.
pub fn display_name(client: &str) -> String {
    match client {
        "cli" => "Command line".into(),
        "alfred" => "Alfred".into(),
        "mcp" => "MCP agent".into(),
        other => other.into(),
    }
}

/// The command that pairs `client`: the default cli client needs no name.
pub fn pair_command(client: &str) -> String {
    let program = program();
    if client == "cli" {
        format!("{program} pair")
    } else {
        format!("{program} pair {client}")
    }
}

/// How to pair `client`, as one sentence an agent can follow.
pub fn pairing_steps(client: &str) -> String {
    let pair = pair_command(client);
    format!(
        "Run `{pair} --write --no-wait` for a code, approve it in {} \
         (Context Tree Settings → Tools and agents), then run `{pair} --write` to finish.",
        browser_in_messages()
    )
}

pub fn not_paired_message(client: &str) -> String {
    format!("This client ({client}) is not paired. {}", pairing_steps(client))
}

/// Adds what to do next to a refusal: the code of a pairing that still waits, or how to ask for write access.
pub fn explain_refusal(client: &str, message: &str, wants_write: bool) -> String {
    let pair = pair_command(client);
    let Ok(token) = load_token(client) else {
        return message.to_owned();
    };
    let pending = pending_pairing(client);
    let status = match &pending {
        Some((_, status)) => Some(status.clone()),
        None => match call("client.status", json!({}), Some(&token)) {
            Ok(Ok(status)) => Some(status),
            _ => None,
        },
    };
    let Some(status) = status else {
        return message.to_owned();
    };
    if status["state"] == "pending" {
        let code = status["code"].as_str().unwrap_or_default();
        return format!(
            "This client's pairing waits for approval in {}: code {code} \
             (Context Tree Settings → Tools and agents). Run `{pair} --write` to wait for it.",
            browser_in_messages()
        );
    }
    if wants_write && status["scopes"]["write"] != true {
        return format!(
            "{message} To propose changes, run `{pair} --write --no-wait` for a code, approve it in {} \
             with changes set to “Ask first”, then run `{pair} --write` to finish.",
            browser_in_messages()
        );
    }
    message.to_owned()
}

fn check_client_name(client: &str) -> Result<()> {
    if is_client_name(client) {
        Ok(())
    } else {
        Err(Error::Usage(format!(
            "Invalid client name {client:?}: use letters, digits, '.', '_' or '-'."
        )))
    }
}

fn read_token(client: &str, path: &Path) -> Result<String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| match error.kind() {
            // Without a host there is nothing to pair with yet, so report that first.
            io::ErrorKind::NotFound if !socket_path().exists() => Error::Unavailable(unavailable_message()),
            io::ErrorKind::NotFound => Error::NotAuthorized(not_paired_message(client)),
            _ => error.into(),
        })?;
    let info = file.metadata()?;
    if !info.is_file() || info.uid() != uid() || info.permissions().mode() & 0o077 != 0 {
        return Err(format!("{} must be an owner-only regular file (chmod 600 it).", path.display()).into());
    }
    let mut buf = Vec::with_capacity(66);
    File::take(file, 66).read_to_end(&mut buf)?;
    let token = String::from_utf8_lossy(&buf);
    let token = token.trim_end_matches('\n');
    if !is_token(token) {
        return Err(Error::NotAuthorized(format!(
            "{} is not a valid token. Pair again with `{}`.",
            path.display(),
            pair_command(client)
        )));
    }
    Ok(token.to_owned())
}

/// The new token waiting for approval and its pairing status, once any approved or refused one is settled:
/// an approved token replaces the old one, and a rejected or expired one is deleted.
pub fn pending_pairing(client: &str) -> Option<(String, Value)> {
    let path = pending_token_path(client);
    if !path.exists() {
        return None;
    }
    let Ok(token) = read_token(client, &path) else {
        let _ = fs::remove_file(&path);
        return None;
    };
    match call("client.status", json!({}), Some(&token)) {
        Ok(Ok(status)) if status["state"] == "paired" => {
            let _ = fs::rename(&path, token_path(client));
            None
        }
        Ok(Ok(status)) => Some((token, status)),
        Ok(Err(error)) if error.code == "unauthorized" => {
            let _ = fs::remove_file(&path);
            None
        }
        _ => None,
    }
}

pub fn load_token(client: &str) -> Result<String> {
    check_client_name(client)?;
    pending_pairing(client);
    read_token(client, &token_path(client))
}

pub fn save_token(client: &str, token: &str) -> Result<()> {
    private_directory(&root_dir())?;
    private_directory(&clients_dir())?;
    crate::paths::write_private(&token_path(client), format!("{token}\n").as_bytes())?;
    Ok(())
}

/// A new token for this client. Firefox only ever sees its digest.
pub struct Pairing {
    pub token: String,
    pub code: String,
    pub expires_at: Option<u64>,
}

/// Asks Firefox to pair `client` and stores the token, which works once the user approves the code.
/// A client that is already paired asks with its own token, so Firefox shows its current access and approving the
/// request updates it. Its token keeps working, and the new one waits in `pending_token_path`, until then.
pub fn request_pairing(client: &str, name: &str, write: bool) -> Result<Pairing> {
    check_client_name(client)?;
    let token = random_hex(32);
    let mut params = json!({"name": name, "digest": digest_of(&token)});
    if write {
        params["write"] = true.into();
    }
    let current = load_token(client).ok().filter(|current| {
        matches!(call("client.status", json!({}), Some(current)), Ok(Ok(status)) if status["state"] == "paired")
    });
    let result = call_ok("client.pair", params, current.as_deref())?;
    let code = result
        .get("code")
        .and_then(Value::as_str)
        .ok_or("Unexpected pairing reply.")?
        .to_owned();
    if current.is_some() {
        private_directory(&clients_dir())?;
        crate::paths::write_private(&pending_token_path(client), format!("{token}\n").as_bytes())?;
    } else {
        save_token(client, &token)?;
    }
    Ok(Pairing {
        token,
        code,
        expires_at: result.get("expiresAt").and_then(Value::as_u64),
    })
}

/// Generates the idempotency key `action.submit` needs.
pub fn idempotency_key() -> String {
    random_hex(16)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_gets_the_flag_of_the_browser_whose_host_runs_and_else_says_what_to_add() {
        let command = |running| doctor_command("context-tree", running);
        assert_eq!(command(Some("Firefox")), ("context-tree doctor".to_owned(), None));
        assert_eq!(
            command(Some("Google Chrome")),
            ("context-tree doctor --browser chrome".to_owned(), None)
        );
        assert_eq!(
            command(Some("Chromium")),
            ("context-tree doctor --browser chromium".to_owned(), None)
        );
        // `doctor` knows no registration of another browser, and nothing about a browser while no host runs.
        for unknown in [Some("a Chromium-based browser"), None] {
            let (doctor, note) = command(unknown);
            assert_eq!(doctor, "context-tree doctor");
            let note = note.expect("what to add for another browser");
            for browser in [Browser::Chrome, Browser::Chromium] {
                assert!(note.contains(browser.name()), "{note}");
                assert!(note.contains(&format!("`{}`", browser.flag().trim())), "{note}");
            }
        }
    }

    #[test]
    fn only_an_extension_without_create_is_called_too_old() {
        let operations = json!([{"type": "close"}, {"type": "create", "name": "A"}]);
        let error = |path: &str, keyword: &str| json!({"code": "invalid_params", "details": {"errors": [{"path": path, "keyword": keyword}]}});
        assert!(lacks_create(&error("/operations/1", "oneOf"), &operations));
        for (path, keyword) in [("/operations/0", "oneOf"), ("/operations/1/name", "maxLength")] {
            assert!(!lacks_create(&error(path, keyword), &operations), "{path}");
        }
        assert!(!lacks_create(&json!({"code": "conflict"}), &operations));
    }

    #[test]
    fn client_names_are_safe_file_names() {
        for good in ["cli", "alfred", "claude-code", "a.b_c"] {
            assert!(is_client_name(good), "{good}");
        }
        for bad in ["", ".hidden", "a/b", "../x", "a b", &"x".repeat(41)] {
            assert!(!is_client_name(bad), "{bad}");
        }
    }

    #[test]
    fn digests_are_sha256_hex() {
        assert_eq!(
            digest_of("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
