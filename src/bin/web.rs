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
    loop {
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        request.extend_from_slice(&chunk[..count]);
        if let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&request[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    line.strip_prefix("Content-Length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                })
                .unwrap_or(0);
            if request.len() >= header_end + 4 + content_length {
                break;
            }
        }
    }
    let request = String::from_utf8_lossy(&request);
    let Some((head, body)) = request.split_once("\r\n\r\n") else {
        return Ok(());
    };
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
        ("POST", "/api/download") => download(&mut stream, body),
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
    let result = Command::new(binary)
        .arg(&input)
        .arg("--output")
        .arg(&temp)
        .output();
    let file = result.ok().and_then(|output| {
        if !output.status.success() {
            return None;
        }
        find_media(&temp)
    });
    let Some(file) = file else {
        let _ = fs::remove_dir_all(&temp);
        return respond(
            stream,
            422,
            "application/json",
            br#"{"error":"The archive did not return a downloadable capture for this link."}"#,
            None,
        );
    };
    let bytes = fs::read(&file)?;
    let filename = file
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("video.webm");
    let disposition = format!("attachment; filename=\"{}\"", filename.replace('"', "_"));
    let result = respond(
        stream,
        200,
        "application/octet-stream",
        &bytes,
        Some(&disposition),
    );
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
    let phrase = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        422 => "Unprocessable Entity",
        _ => "Error",
    };
    let mut headers = format!("HTTP/1.1 {status} {phrase}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    if let Some(disposition) = disposition {
        headers.push_str(&format!("Content-Disposition: {disposition}\r\n"));
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes())?;
    stream.write_all(body)
}
