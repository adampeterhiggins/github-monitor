//! A picture of the app's page.
//!
//! WebKit draws it, not the window server, so it needs no screen-recording
//! permission, never shows another app, and works while the window is covered.
use serde_json::Value;
use tauri::{AppHandle, Manager};

/// `page_width` and `page_height` are the page's own size, in points.
#[cfg(target_os = "macos")]
pub fn capture(app: &AppHandle, page_width: f64, page_height: f64) -> Result<Value, String> {
    use base64::Engine;
    use std::sync::mpsc;
    use std::time::Duration;

    let window = app.get_webview_window("main").ok_or("The app's window is closed")?;
    let (send, receive) = mpsc::channel::<Result<(Vec<u8>, isize, isize), String>>();
    window
        .with_webview(move |webview| {
            use block2::RcBlock;
            use objc2::MainThreadMarker;
            use objc2_app_kit::NSImage;
            use objc2_foundation::{NSError, NSNumber, NSPoint, NSRect, NSSize};
            use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

            let Some(main) = MainThreadMarker::new() else {
                let _ = send.send(Err("Screenshots need the main thread".into()));
                return;
            };
            // SAFETY: Tauri hands over the live WKWebView, on the main thread.
            unsafe {
                let view: &WKWebView = &*webview.inner().cast();
                let config = WKSnapshotConfiguration::new(main);
                let size = view.frame().size;
                let size = NSSize::new(page_width.min(size.width), page_height.min(size.height));
                config.setRect(NSRect::new(NSPoint::new(0.0, 0.0), size));
                // One image pixel per point: a Retina capture is four times the
                // bytes for text that is already readable.
                let scale = view.window().map_or(2.0, |w| w.backingScaleFactor()).max(1.0);
                config.setSnapshotWidth(Some(&NSNumber::new_f64(size.width / scale)));
                let done = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    let _ = send.send(match image.as_ref() {
                        Some(image) => png(image),
                        None => Err(error
                            .as_ref()
                            .map_or_else(|| "WebKit returned no image".into(), |e| e.localizedDescription().to_string())),
                    });
                });
                view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &done);
            }
        })
        .map_err(|e| e.to_string())?;
    let (bytes, width, height) = receive
        .recv_timeout(Duration::from_secs(20))
        .map_err(|_| "The screenshot timed out".to_string())??;
    Ok(serde_json::json!({
        "png": base64::engine::general_purpose::STANDARD.encode(bytes),
        "width": width,
        "height": height,
    }))
}

#[cfg(target_os = "macos")]
fn png(image: &objc2_app_kit::NSImage) -> Result<(Vec<u8>, isize, isize), String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::NSDictionary;

    let rep = image
        .TIFFRepresentation()
        .and_then(|tiff| NSBitmapImageRep::imageRepWithData(&tiff))
        .ok_or("Could not read the screenshot")?;
    // SAFETY: an empty properties dictionary has nothing of the wrong type in it.
    let data = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }
        .ok_or("Could not encode the screenshot")?;
    Ok((data.to_vec(), rep.pixelsWide(), rep.pixelsHigh()))
}

#[cfg(not(target_os = "macos"))]
pub fn capture(_app: &AppHandle, _page_width: f64, _page_height: f64) -> Result<Value, String> {
    Err("Screenshots are only available on macOS".into())
}
