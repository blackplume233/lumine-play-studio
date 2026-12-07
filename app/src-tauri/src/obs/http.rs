use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::{pipeline, update, FrameMetadata, Shared};

const MAX_CLIENTS: usize = 16;
const MAX_STREAMS: usize = 8;
const REQUEST_SIZE: usize = 8192;
const TIMEOUT: Duration = Duration::from_secs(2);
const SNAPSHOT_WAIT: Duration = Duration::from_millis(150);
const BOUNDARY: &str = "lumine-frame";

pub(super) fn serve(listener: TcpListener, port: u16, token: &[u8], state: &Shared, bounds: (u32, u32)) {
    let clients = Arc::new(AtomicUsize::new(0));
    let streams = Arc::new(AtomicUsize::new(0));
    let token: Arc<[u8]> = Arc::from(token);
    let host: Arc<str> = format!("127.0.0.1:{port}").into();
    while !state.0.lock().unwrap().ended {
        match listener.accept() {
            Ok((socket, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let Some(slot) = Slot::take(&clients, MAX_CLIENTS) else {
                    continue;
                };
                let state = Arc::clone(state);
                let token = Arc::clone(&token);
                let host = Arc::clone(&host);
                let streams = Arc::clone(&streams);
                let _ = thread::Builder::new().name("obs-http-client".into()).spawn(move || {
                    let _slot = slot;
                    let _ = handle(socket, &host, &token, &state, &streams, bounds);
                });
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(10)),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                eprintln!("OBS HTTP listener: {error}");
                return;
            }
        }
    }
}

struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(counter: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
        let mut count = counter.load(Ordering::Relaxed);
        while count < max {
            match counter.compare_exchange_weak(count, count + 1, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => return Some(Self(Arc::clone(counter))),
                Err(actual) => count = actual,
            }
        }
        None
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn handle(
    mut socket: TcpStream,
    host: &str,
    token: &[u8],
    state: &Shared,
    streams: &Arc<AtomicUsize>,
    bounds: (u32, u32),
) -> io::Result<()> {
    socket.set_nonblocking(false)?;
    socket.set_write_timeout(Some(TIMEOUT))?;
    socket.set_nodelay(true)?;
    let mut buffer = [0u8; REQUEST_SIZE];
    let Some(request) = read_request(&mut socket, &mut buffer)? else {
        return reply(&mut socket, "400 Bad Request", "text/plain", b"Invalid request", None);
    };
    let mut lines = request.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split_ascii_whitespace();
    let (Some(method), Some(target), Some(version), None) = (first.next(), first.next(), first.next(), first.next()) else {
        return reply(&mut socket, "400 Bad Request", "text/plain", b"Invalid request", None);
    };
    let mut hosts = lines.filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case("Host").then_some(value.trim())
    });
    let host_valid = match hosts.next() {
        Some(value) => value == host && hosts.next().is_none(),
        None => version == "HTTP/1.0",
    };
    if !host_valid || !matches!(version, "HTTP/1.0" | "HTTP/1.1") {
        return reply(&mut socket, "400 Bad Request", "text/plain", b"Invalid request", None);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let mut evidence = false;
    let mut cursor = false;
    let mut grid = false;
    let mut authorized = None;
    for param in query.split('&') {
        match param.split_once('=') {
            Some(("token", value)) if authorized.is_none() => {
                authorized = Some(decode_query(value).is_some_and(|value| matches_token(&value, token)));
            }
            Some(("token", _)) => authorized = Some(false),
            Some(("evidence", "1")) => evidence = true,
            Some(("cursor", "1")) => cursor = true,
            Some(("grid", "1")) => grid = true,
            _ => {}
        }
    }
    if authorized != Some(true) {
        return reply(&mut socket, "403 Forbidden", "text/plain", b"OBS token required", None);
    }
    if method != "GET" {
        return reply(&mut socket, "405 Method Not Allowed", "text/plain", b"GET required", Some("Allow: GET\r\n"));
    }
    match path {
        "/status" => {
            let status = state.0.lock().unwrap().status();
            let body = serde_json::to_vec(&status).map_err(io::Error::other)?;
            reply(&mut socket, "200 OK", "application/json", &body, None)
        }
        "/latest.jpg" => {
            let frame = {
                let mut guard = state.0.lock().unwrap();
                if evidence {
                    let now = Instant::now();
                    if guard.wants_evidence(now) && guard.encode_error.is_none() && guard.archive_error.is_none() {
                        let min_id = guard.evidence().map_or(0, |frame| frame.meta.frame_id);
                        let min_captured = guard.live_raw(now).map(|raw| raw.captured);
                        guard.evidence_requested = true;
                        state.1.notify_all();
                        (guard, _) = state.1.wait_timeout_while(guard, SNAPSHOT_WAIT, |guard| {
                            let now = Instant::now();
                            guard.evidence_requested
                                && !guard.ended
                                && guard.live_raw(now).is_some()
                                && guard.encode_error.is_none()
                                && guard.archive_error.is_none()
                                && !guard.evidence().is_some_and(|frame| {
                                    frame.meta.frame_id > min_id
                                        && min_captured.is_none_or(|captured| frame.raw.captured >= captured)
                                })
                        }).unwrap();
                    }
                    guard.evidence().cloned()
                } else {
                    if guard.wants_snapshot() && guard.encode_error.is_none() {
                        guard.snapshot_requested = true;
                        state.1.notify_all();
                        (guard, _) = state.1.wait_timeout_while(guard, SNAPSHOT_WAIT, |guard| {
                            guard.snapshot_requested && guard.live_raw(Instant::now()).is_some()
                        }).unwrap();
                    }
                    guard.live().cloned()
                }
            };
            let Some(frame) = frame else { return frame_unavailable(&mut socket) };
            if cursor || grid {
                match pipeline::annotated_snapshot(&frame, bounds, cursor, grid) {
                    Ok(Some((jpeg, cursor_frame))) => {
                        if !state.0.lock().unwrap().frame_is_live(&frame) {
                            return frame_unavailable(&mut socket);
                        }
                        let meta = FrameMetadata { bytes: jpeg.len(), ..frame.meta.clone() };
                        let header = match cursor_frame {
                            Some(cursor_frame) => frame_header(&CursorMetadata { meta, cursor_frame })?,
                            None => frame_header(&meta)?,
                        };
                        return reply(&mut socket, "200 OK", "image/jpeg", &jpeg, Some(&header));
                    }
                    Ok(None) => {}
                    Err(error) => return reply(&mut socket, "503 Service Unavailable", "text/plain", error.as_bytes(), None),
                }
            }
            let header = frame_header(&frame.meta)?;
            reply(&mut socket, "200 OK", "image/jpeg", &frame.jpeg, Some(&header))
        }
        "/stream" => {
            let Some(_slot) = Slot::take(streams, MAX_STREAMS) else {
                return reply(&mut socket, "503 Service Unavailable", "text/plain", b"Too many OBS streams", None);
            };
            update(state, |state| state.preview_clients += 1);
            let result = stream(&mut socket, state);
            update(state, |state| state.preview_clients -= 1);
            result
        }
        _ => reply(&mut socket, "404 Not Found", "text/plain", b"Not found", None),
    }
}

fn read_request<'a>(socket: &mut TcpStream, buffer: &'a mut [u8]) -> io::Result<Option<&'a str>> {
    let deadline = Instant::now() + TIMEOUT;
    let mut filled = 0;
    while filled < buffer.len() {
        let time = deadline.saturating_duration_since(Instant::now());
        if time.is_zero() {
            break;
        }
        socket.set_read_timeout(Some(time))?;
        let count = socket.read(&mut buffer[filled..])?;
        if count == 0 {
            break;
        }
        let start = filled.saturating_sub(3);
        filled += count;
        if let Some(end) = buffer[start..filled].windows(4).position(|bytes| bytes == b"\r\n\r\n") {
            return Ok(std::str::from_utf8(&buffer[..start + end]).ok());
        }
    }
    Ok(None)
}

fn decode_query(value: &str) -> Option<Vec<u8>> {
    let mut decoded = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        match byte {
            b'%' => {
                let high = char::from(bytes.next()?).to_digit(16)?;
                let low = char::from(bytes.next()?).to_digit(16)?;
                decoded.push((high * 16 + low) as u8);
            }
            b'+' => decoded.push(b' '),
            byte => decoded.push(byte),
        }
    }
    Some(decoded)
}

fn matches_token(provided: &[u8], secret: &[u8]) -> bool {
    provided.len() == secret.len()
        && provided.iter().zip(secret).fold(0u8, |difference, (a, b)| difference | (a ^ b)) == 0
}

#[derive(Serialize)]
struct CursorMetadata {
    #[serde(flatten)]
    meta: FrameMetadata,
    cursor_frame: [u32; 2],
}

fn frame_header(frame: &impl Serialize) -> io::Result<String> {
    let metadata = serde_json::to_string(frame).map_err(io::Error::other)?;
    Ok(format!("X-Lumine-Frame: {metadata}\r\n"))
}

fn frame_unavailable(socket: &mut TcpStream) -> io::Result<()> {
    reply(socket, "503 Service Unavailable", "text/plain", b"Waiting for an OBS frame", None)
}

fn response_headers(socket: &mut TcpStream, status: &str, content_type: &str) -> io::Result<()> {
    write!(socket, "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nConnection: close\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\n")
}

fn reply(socket: &mut TcpStream, status: &str, content_type: &str, body: &[u8], extra: Option<&str>) -> io::Result<()> {
    response_headers(socket, status, content_type)?;
    write!(socket, "Content-Length: {}\r\n{}\r\n", body.len(), extra.unwrap_or_default())?;
    socket.write_all(body)
}

fn stream(socket: &mut TcpStream, state: &Shared) -> io::Result<()> {
    response_headers(socket, "200 OK", &format!("multipart/x-mixed-replace; boundary={BOUNDARY}"))?;
    socket.write_all(b"\r\n")?;
    let mut frame_id = 0;
    loop {
        let frame = {
            let guard = state.0.lock().unwrap();
            let (guard, _) = state.1.wait_timeout_while(guard, TIMEOUT, |guard| {
                !guard.ended && guard.live().map_or(true, |frame| frame.meta.frame_id <= frame_id)
            }).unwrap();
            if guard.ended {
                return write!(socket, "--{BOUNDARY}--\r\n");
            }
            guard.live().filter(|frame| frame.meta.frame_id > frame_id).cloned()
        };
        if let Some(frame) = frame {
            frame_id = frame.meta.frame_id;
            let header = frame_header(&frame.meta)?;
            write!(socket, "--{BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n{header}\r\n", frame.jpeg.len())?;
            socket.write_all(&frame.jpeg)?;
            socket.write_all(b"\r\n")?;
        } else {
            // A stream without frames still needs to notice a disconnected browser.
            socket.set_nonblocking(true)?;
            let result = socket.peek(&mut [0; 1]);
            socket.set_nonblocking(false)?;
            match result {
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                _ => return Ok(()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{Frame, RawFrame, State};
    use lumine_play_studio_lib::native::obs_capture::BgraFrame;
    use std::net::Ipv4Addr;
    use std::sync::{Condvar, Mutex};

    fn http_get(port: u16, path: &str) -> String {
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        write!(stream, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).unwrap();
        String::from_utf8_lossy(&response).into_owned()
    }

    #[test]
    fn evidence_request_triggers_on_demand_archive_and_falls_back_cleanly() {
        let shared: Shared = Arc::new((Mutex::new(State::new("fixture".into(), 30)), Condvar::new()));
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let token = b"secret";

        let server_state = Arc::clone(&shared);
        let server = thread::spawn(move || serve(listener, port, token, &server_state, (128, 128)));

        // Without any live capture frame, ?evidence=1 fails fast with 503.
        let started = Instant::now();
        let empty = http_get(port, "/latest.jpg?evidence=1&token=secret");
        assert!(empty.starts_with("HTTP/1.1 503 Service Unavailable"), "{empty}");
        assert!(started.elapsed() < Duration::from_millis(80));

        // Publish a live raw frame and verify ?evidence=1 sets evidence_requested and returns
        // the newly archived frame as soon as the archiver publishes it.
        let now = Instant::now();
        update(&shared, |state| {
            state.publish_raw(RawFrame {
                image: BgraFrame::new(4, 4, vec![7; 64]),
                client_bbox: [0, 0, 4, 4], backend: "wgc", captured: now, epoch: 0,
            }, 1, now);
        });
        let archiver_state = Arc::clone(&shared);
        let archiver = thread::spawn(move || {
            let mut guard = archiver_state.0.lock().unwrap();
            (guard, _) = archiver_state.1.wait_timeout_while(guard, Duration::from_millis(200), |state| {
                !state.evidence_requested
            }).unwrap();
            assert!(guard.evidence_requested);
            let raw = Arc::clone(guard.raw.as_ref().unwrap());
            guard.latest_evidence = Some(Arc::new(Frame {
                meta: FrameMetadata {
                    frame_id: 5, elapsed: 0.1, width: 4, height: 4, client_bbox: [0, 0, 4, 4],
                    captured_at: 100.0, bytes: 4, file: Some("frames/00000005.jpg".into()),
                },
                jpeg: Arc::new(vec![0xff, 0xd8, 0xff, 0xd9]),
                raw,
                observed: Instant::now(),
            }));
            guard.evidence_requested = false;
            archiver_state.1.notify_all();
        });

        let fast = http_get(port, "/latest.jpg?evidence=1&token=secret");
        archiver.join().unwrap();
        assert!(fast.starts_with("HTTP/1.1 200 OK"), "{fast}");
        assert!(fast.contains("\"file\":\"frames/00000005.jpg\""), "{fast}");

        // If a newer raw frame arrives and archive fails/stalls, ?evidence=1 falls back cleanly to latest_evidence.
        let later = Instant::now();
        update(&shared, |state| {
            state.publish_raw(RawFrame {
                image: BgraFrame::new(4, 4, vec![9; 64]),
                client_bbox: [0, 0, 4, 4], backend: "wgc", captured: later, epoch: 0,
            }, 2, later);
            state.archive_error = Some("disk full".into());
        });
        let fallback = http_get(port, "/latest.jpg?evidence=1&token=secret");
        assert!(fallback.starts_with("HTTP/1.1 200 OK"), "{fallback}");
        assert!(fallback.contains("\"frame_id\":5"), "{fallback}");

        update(&shared, |state| state.ended = true);
        server.join().unwrap();
    }
}
