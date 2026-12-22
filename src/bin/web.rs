use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread;

const INDEX: &str = include_str!("../../web/index.html");

fn main() -> std::io::Result<()> {
    let address = std::env::var("YTB_WAYBACK_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let listener = TcpListener::bind(&address)?;
    eprintln!("ytb-wayback web listening on http://{address}");
    for stream in listener.incoming().flatten() {
        thread::spawn(|| {
            if let Err(error) = handle(stream) {
                eprintln!("request error: {error}");
            }
        });
    }
    Ok(())
}

fn handle(mut stream: TcpStream) -> std::io::Result<()> {
    let mut request = Vec::new();
    let mut chunk = [0_u8; 4096];
    let mut header_end;
    let mut content_length;
    loop {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Ok(());
        }
        request.extend_from_slice(&chunk[..count]);
        let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") else {
            if request.len() > 16 * 1024 {
                return respond(
                    &mut stream,
                    400,
                    "text/plain; charset=utf-8",
                    b"Headers too large",
                    None,
                );
            }
            continue;
        };
        header_end = end;
        let headers = String::from_utf8_lossy(&request[..header_end]);
        content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        if content_length > 16 * 1024 {
            return respond(
                &mut stream,
                413,
                "text/plain; charset=utf-8",
                b"Request too large",
                None,
            );
        }
        if request.len() >= header_end + 4 + content_length {
            break;
        }
    }
    let head = String::from_utf8_lossy(&request[..header_end]);
    let body_start = header_end + 4;
    let body_end = body_start + content_length;
    let body = String::from_utf8_lossy(&request[body_start..body_end]);
    let mut lines = head.lines();
    let Some(request_line) = lines.next() else {
        return Ok(());
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");

    match (method, path) {
        ("GET", "/") => respond(
            &mut stream,
            200,
            "text/html; charset=utf-8",
            INDEX.as_bytes(),
            None,
        ),
        ("POST", "/api/download") => download(&mut stream, &body),
        _ => respond(
            &mut stream,
            404,
            "text/plain; charset=utf-8",
            b"Not found",
            None,
        ),
    }
}

fn download(stream: &mut TcpStream, body: &str) -> std::io::Result<()> {
    let input = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|json| json.get("input").and_then(Value::as_str).map(str::to_owned));
    let Some(input) = input.filter(|value| !value.trim().is_empty()) else {
        return respond(
            stream,
            400,
            "application/json",
            br#"{"error":"Paste a video URL or ID first."}"#,
            None,
        );
    };

    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let temp = std::env::temp_dir().join(format!("ytb-wayback-web-{}-{nonce}", std::process::id()));
    let _ = fs::remove_dir_all(&temp);
    fs::create_dir_all(&temp)?;
    let binary = std::env::var_os("YTB_WAYBACK_BIN")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .map(|path| path.with_file_name("ytb-wayback"))
        })
        .unwrap_or_else(|| PathBuf::from("ytb-wayback"));
    let result = Command::new(&binary)
        .arg(&input)
        .arg("--output")
        .arg(&temp)
        .output();
    match result {
        Ok(output) if output.status.success() => {}
        Ok(output) => {
            let _ = fs::remove_dir_all(&temp);
            let detail = String::from_utf8_lossy(&output.stderr);
            let detail = detail.trim();
            let message = if detail.is_empty() {
                "No downloadable archive capture found."
            } else {
                detail
            };
            let body = serde_json::json!({"error": message}).to_string();
            return respond(
                stream,
                422,
                "application/json; charset=utf-8",
                body.as_bytes(),
                None,
            );
        }
        Err(error) => {
            let _ = fs::remove_dir_all(&temp);
            let message = format!("Could not start downloader {}: {error}", binary.display());
            let body = serde_json::json!({"error": message}).to_string();
            return respond(
                stream,
                500,
                "application/json; charset=utf-8",
                body.as_bytes(),
                None,
            );
        }
    }
    let Some(file) = find_media(&temp) else {
        let _ = fs::remove_dir_all(&temp);
        return respond(
            stream,
            500,
            "application/json; charset=utf-8",
            br#"{"error":"Downloader succeeded but no media file was produced."}"#,
            None,
        );
    };
    let mut input = fs::File::open(&file)?;
    let length = input.metadata()?.len();
    let filename = file
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("video.bin");
    let safe_filename: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let disposition = format!("attachment; filename=\"{safe_filename}\"");
    write_headers(
        stream,
        200,
        "application/octet-stream",
        length,
        Some(&disposition),
    )?;
    let mut buffer = [0_u8; 64 * 1024];
    let result = loop {
        let count = match input.read(&mut buffer) {
            Ok(0) => break Ok(()),
            Ok(count) => count,
            Err(error) => break Err(error),
        };
        if let Err(error) = stream.write_all(&buffer[..count]) {
            break Err(error);
        }
    };
    let _ = fs::remove_dir_all(&temp);
    result
}

fn find_media(root: &Path) -> Option<PathBuf> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(path) = stack.pop() {
        for entry in fs::read_dir(path).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            if path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| matches!(ext, "webm" | "mp4" | "mkv" | "m4a"))
            {
                return Some(path);
            }
        }
    }
    None
}

fn respond(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
    disposition: Option<&str>,
) -> std::io::Result<()> {
    write_headers(stream, status, content_type, body.len() as u64, disposition)?;
    stream.write_all(body)
}

fn write_headers(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    content_length: u64,
    disposition: Option<&str>,
) -> std::io::Result<()> {
    let phrase = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        422 => "Unprocessable Entity",
        413 => "Payload Too Large",
        _ => "Error",
    };
    let mut headers = format!("HTTP/1.1 {status} {phrase}\r\nContent-Type: {content_type}\r\nContent-Length: {content_length}\r\nConnection: close\r\n");
    if let Some(disposition) = disposition {
        headers.push_str(&format!("Content-Disposition: {disposition}\r\n"));
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes())
}
